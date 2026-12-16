/**
 * packaging.test.mjs — round-2 packaged modes: --wake / --connect /
 * --status and auto-start entries pointing at the binary itself.
 * Run after `npm run build`: node --test test/packaging.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");

function runBridge(args, env) {
  const child = spawn(process.execPath, [entry, ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  return { child, output: () => out };
}

async function waitFor(fn, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("waitFor timed out");
}

test("auto-start plan: packaged binary runs itself with --wake on every OS", async () => {
  const { getAutostartPlan } = await import("../dist/startup.js");
  const exe = "C:\\Users\\Test User\\bridge.exe";
  const win = getAutostartPlan("auto_start", { platform: "win32", dir: "C:\\bridge", sea: true, execPath: exe });
  assert.equal(win.runCommands[0].args.at(-2), `"${exe}" "--wake"`);
  const mac = getAutostartPlan("auto_start", { platform: "darwin", home: "/Users/test", dir: "/tmp/bridge", sea: true, execPath: "/Users/test/bridge" });
  assert.match(mac.createFiles[0].content, /<string>\/Users\/test\/bridge<\/string>\s*<string>--wake<\/string>/);
  const lin = getAutostartPlan("auto_start", { platform: "linux", home: "/home/test", dir: "/tmp/bridge", sea: true, execPath: "/home/test/bridge" });
  assert.match(lin.createFiles[0].content, /Exec=\/home\/test\/bridge --wake/);
  // No plan may reference files a download user does not have.
  for (const plan of [win, mac, lin]) {
    assert.ok(!JSON.stringify(plan).includes("wake-helper.js"));
    assert.ok(!JSON.stringify(plan).includes("dist"));
  }
});

test("auto-start plan: source install falls back to wake-helper.js / dist --wake", async () => {
  const { getAutostartPlan } = await import("../dist/startup.js");
  // Repo root has wake-helper.js -> dev fallback uses it.
  const dev = getAutostartPlan("auto_start", { platform: "linux", home: "/home/test", dir: root, sea: false, nodePath: "/usr/bin/node" });
  assert.match(dev.createFiles[0].content, /wake-helper\.js/);
  // Folder without wake-helper.js -> built bridge --wake mode.
  const bare = mkdtempSync(join(tmpdir(), "ig-bridge-bare-"));
  const plan = getAutostartPlan("auto_start", { platform: "linux", home: "/home/test", dir: bare, sea: false, nodePath: "/usr/bin/node" });
  assert.match(plan.createFiles[0].content, /dist\/index\.js --wake/);
});

test("--status prints friendly screen, no token, exits", async () => {
  const home = mkdtempSync(join(tmpdir(), "ig-bridge-status-"));
  const { child, output } = runBridge(["--status"], { BRIDGE_HOME: home });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0);
  assert.match(output(), /no account connected yet/);
  assert.match(output(), /--connect/);
  assert.match(output(), /mcpServers/);
});

test("--wake: status public, wrong token 401, lockout after 5", async () => {
  const home = mkdtempSync(join(tmpdir(), "ig-bridge-wake-"));
  const { child, output } = runBridge(["--wake", "--port", "0"], { BRIDGE_HOME: home, WAKE_SECRET: "test-wake-secret" });
  try {
    const port = await waitFor(() => output().match(/Listening on :(\d+)/)?.[1]);
    const base = `http://127.0.0.1:${port}`;
    const st = await (await fetch(`${base}/status`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.running, false);
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/wake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "wrong" }) });
      assert.equal(r.status, 401);
    }
    const blocked = await fetch(`${base}/wake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "test-wake-secret" }) });
    assert.equal(blocked.status, 429, "even the right token is blocked during lockout");
  } finally {
    child.kill("SIGTERM");
  }
});

test("--connect: full loop saves account, ticket + refresh, no token in .env", async () => {
  // Fake backend: only /media/ticket is called by the listener.
  const backend = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/media/ticket") {
      res.writeHead(201, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ upload_ticket: "ticket-1", refresh_token: "refresh-1" }));
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const backendUrl = `http://127.0.0.1:${backend.address().port}`;
  const home = mkdtempSync(join(tmpdir(), "ig-bridge-connect-"));
  const { child, output } = runBridge(
    ["--connect", "--backend", backendUrl, "--port", "0", "--no-open"],
    { BRIDGE_HOME: home, BRIDGE_TOKEN_STORE: "off" },
  );
  try {
    const startUrl = await waitFor(() => output().match(/https?:\/\/\S+\/oauth\/instagram-login\/start\S*/)?.[0]);
    const u = new URL(startUrl);
    const returnTo = u.searchParams.get("return_to");
    const deliveryToken = u.searchParams.get("delivery_token");
    assert.ok(returnTo.startsWith("http://127.0.0.1:"));
    // Wrong delivery token is refused.
    let r = await fetch(returnTo, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deliveryToken: "nope", igUserId: "123", accessToken: "FAKE-TOKEN" }) });
    assert.equal(r.status, 403);
    // Real delivery.
    r = await fetch(returnTo, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryToken, igUserId: "123456", igUsername: "test.user", accessToken: "FAKE-TOKEN-XYZ", expiresIn: 3600 }),
    });
    assert.equal(r.status, 200);
    const code = await new Promise((res) => child.on("exit", res));
    assert.equal(code, 0, "listener exits after one connect");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(cfg.accounts[0].id, "test-user");
    assert.equal(cfg.accounts[0].ig_access_token, "FAKE-TOKEN-XYZ"); // store off in test
    assert.equal(cfg.default_account_id, "test-user");
    const env = readFileSync(join(home, ".env"), "utf8");
    assert.match(env, /IG_DRY_RUN=false/);
    assert.match(env, /MEDIA_UPLOAD_TICKET=ticket-1/);
    assert.match(env, /MEDIA_REFRESH_TOKEN=refresh-1/);
    assert.match(env, new RegExp(`BRIDGE_BACKEND_URL=${backendUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.ok(!env.includes("FAKE-TOKEN-XYZ"), "token must never be written to .env");
    assert.ok(existsSync(join(home, "config.json")));
  } finally {
    child.kill("SIGTERM");
    backend.close();
  }
});
