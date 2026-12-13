/**
 * listener-accounts.test.js — the OAuth "add account" flow, end to end
 * against the REAL local-callback-listener (no fake).
 *
 * Run:  cd backend && npm test   (or: node --test test/listener-accounts.test.js)
 *
 * Each test spawns the listener in a fresh temp dir with its own
 * --config / --env, reads the delivery token it prints on stdout
 * (exactly like the real installer does), then POSTs the OAuth result
 * the backend callback page would POST from the user's browser.
 *
 * NO REAL META / BACKEND: --backend points at a closed port, so the
 * upload-ticket fetch fails non-fatally (the listener logs it and
 * still returns 200 — that path is asserted nowhere, it just must
 * not break the delivery). All tokens / IG ids here are FAKE.
 * The listener's own stdout/stderr and every response are asserted
 * to never contain a token value.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createNetServer } from "node:net";

const LISTENER = fileURLToPath(new URL("../src/local-callback-listener.js", import.meta.url));

const FAKE = {
  aId: "17841430973556001",
  aToken: "EAA_FAKE_TOKEN_STUDPLAYZ_abc123",
  aToken2: "EAA_FAKE_TOKEN_STUDPLAYZ_v2_def456",
  bId: "17841430973556002",
  bToken: "EAA_FAKE_TOKEN_BUILDERJI_xyz789",
  legacyId: "12345678901234567",
  legacyToken: "EAA_LEGACY_FAKE_TOKEN_abc123",
};

/** A free localhost port (bind 0, read it, close). */
async function freePort() {
  const s = createNetServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function waitExit(proc, ms = 5000) {
  if (proc.exitCode !== null) return proc.exitCode;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolve(proc.exitCode);
    }, ms);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** Start the listener in a temp dir. Returns { dir, port, deliveryToken, stdout, stop }. */
async function startListener({ configPath, envPath, stay = true }) {
  const dir = mkdtempSync(join(tmpdir(), "ig-listener-"));
  const config = configPath ?? join(dir, "config.json");
  const env = envPath ?? join(dir, ".env");
  const port = await freePort();
  const args = [
    LISTENER,
    "--backend", "http://127.0.0.1:9",
    "--port", String(port),
    "--config", config,
    "--env", env,
  ];
  if (stay) args.push("--stay");
  const proc = spawn("node", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => { stdout += d.toString(); });
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  // Wait until the start URL (with the delivery token) is printed.
  const deadline = Date.now() + 5000;
  let deliveryToken = null;
  while (Date.now() < deadline) {
    const m = stdout.match(/delivery_token=([A-Za-z0-9_-]+)/);
    if (m) { deliveryToken = m[1]; break; }
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(deliveryToken, `listener did not print a delivery token (stdout: ${stdout.slice(-500)} stderr: ${stderr.slice(-500)})`);
  return {
    dir, config, env, port, proc,
    deliveryToken,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    stop: async () => {
      if (proc.exitCode === null) proc.kill("SIGTERM");
      await waitExit(proc);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function postResult(port, body, rawBody) {
  const res = await fetch(`http://127.0.0.1:${port}/oauth-result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody ?? JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function readConfig(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

function assertNoSecrets(...texts) {
  for (const secret of [FAKE.aToken, FAKE.aToken2, FAKE.bToken, FAKE.legacyToken]) {
    for (const t of texts) assert.ok(!t.includes(secret), `output leaked a token: ${secret.slice(0, 12)}…`);
  }
}

function resultBody(deliveryToken, { igUserId, igUsername, accessToken, expiresAt }) {
  return { deliveryToken, igUserId, igUsername, accessToken, expiresAt };
}

test("first account: creates config.json list + .env pair, becomes default, exits 0", async () => {
  const l = await startListener({ stay: false });
  try {
    const expiresAt = Date.now() + 60 * 86400 * 1000;
    const r = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.aId, igUsername: "stud.playz", accessToken: FAKE.aToken, expiresAt,
    }));
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.deepEqual(r.json.account, { id: "stud-playz", username: "stud.playz" });
    assert.equal(r.json.reconnected, false);
    assert.equal(r.json.default_account_id, "stud-playz");
    assert.ok(!r.text.includes(FAKE.aToken), "response must not contain the token");

    const cfg = readConfig(l.config);
    assert.equal(cfg.accounts.length, 1);
    assert.deepEqual(cfg.accounts[0], {
      id: "stud-playz",
      username: "stud.playz",
      ig_user_id: FAKE.aId,
      ig_access_token: FAKE.aToken,
      token_expires_at: expiresAt,
    });
    assert.equal(cfg.default_account_id, "stud-playz");
    assert.equal(statSync(l.config).mode & 0o777, 0o600, "config.json must be 0600");
    // First account writes IG_USER_ID + live mode to .env, but NOT the
    // token (config.json + OS credential store only — no plain-text copy).
    const env = readFileSync(l.env, "utf-8");
    assert.ok(env.includes(`IG_USER_ID=${FAKE.aId}`));
    assert.ok(env.includes("IG_DRY_RUN=false"));
    assert.ok(!env.includes(FAKE.aToken), ".env must not contain the token");
    assertNoSecrets(l.stdout, l.stderr);
    assert.equal(await waitExit(l.proc), 0, "listener exits 0 after one delivery");
  } finally {
    await l.stop();
  }
});

test("second account: appends, keeps the first account and the default, .env untouched", async () => {
  const l = await startListener({});
  try {
    const cfg0 = {
      startup_mode: "on_demand",
      accounts: [{ id: "stud-playz", username: "stud.playz", ig_user_id: FAKE.aId, ig_access_token: FAKE.aToken, token_expires_at: 1111111111111 }],
      default_account_id: "stud-playz",
    };
    writeFileSync(l.config, `${JSON.stringify(cfg0, null, 2)}\n`);
    writeFileSync(l.env, `IG_USER_ID=${FAKE.aId}\nIG_ACCESS_TOKEN=${FAKE.aToken}\n`);
    const envBefore = readFileSync(l.env, "utf-8");

    const r = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.bId, igUsername: "w.builderji", accessToken: FAKE.bToken, expiresAt: Date.now() + 60 * 86400 * 1000,
    }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.account, { id: "w-builderji", username: "w.builderji" });
    assert.equal(r.json.reconnected, false);
    assert.equal(r.json.default_account_id, "stud-playz", "existing default must not move");

    const cfg = readConfig(l.config);
    assert.equal(cfg.accounts.length, 2);
    assert.equal(cfg.accounts[0].ig_access_token, FAKE.aToken, "first account untouched");
    assert.equal(cfg.accounts[0].token_expires_at, 1111111111111);
    assert.equal(cfg.accounts[1].id, "w-builderji");
    assert.equal(cfg.startup_mode, "on_demand", "other config keys preserved");
    assert.equal(readFileSync(l.env, "utf-8"), envBefore, ".env must not be rewritten for a second account");
    assertNoSecrets(l.stdout, l.stderr, r.text);
  } finally {
    await l.stop();
  }
});

test("re-connect: same username updates the token in place, no duplicate", async () => {
  const l = await startListener({});
  try {
    const oldExpiry = Date.now() + 5 * 86400 * 1000;
    writeFileSync(l.config, JSON.stringify({
      accounts: [{ id: "stud-playz", username: "stud.playz", ig_user_id: FAKE.aId, ig_access_token: FAKE.aToken, token_expires_at: oldExpiry }],
      default_account_id: "stud-playz",
    }));
    const newExpiry = Date.now() + 60 * 86400 * 1000;
    const r = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.aId, igUsername: "stud.playz", accessToken: FAKE.aToken2, expiresAt: newExpiry,
    }));
    assert.equal(r.status, 200);
    assert.equal(r.json.reconnected, true);
    const cfg = readConfig(l.config);
    assert.equal(cfg.accounts.length, 1, "no duplicate entry");
    assert.equal(cfg.accounts[0].ig_access_token, FAKE.aToken2, "token updated");
    assert.equal(cfg.accounts[0].token_expires_at, newExpiry, "expiry updated");
    assert.equal(cfg.default_account_id, "stud-playz");
    assertNoSecrets(l.stdout, l.stderr, r.text);
  } finally {
    await l.stop();
  }
});

test("legacy migration: .env-only setup gains a list with the old account first, default stays the old one", async () => {
  const l = await startListener({});
  try {
    writeFileSync(l.env, `IG_USER_ID=${FAKE.legacyId}\nIG_ACCESS_TOKEN=${FAKE.legacyToken}\n`);
    const envBefore = readFileSync(l.env, "utf-8");
    assert.ok(!existsSync(l.config), "no config.json yet");

    const r = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.aId, igUsername: "stud.playz", accessToken: FAKE.aToken, expiresAt: Date.now() + 60 * 86400 * 1000,
    }));
    assert.equal(r.status, 200);
    assert.equal(r.json.reconnected, false);
    assert.equal(r.json.default_account_id, "default", "the previous (legacy) account stays the default");

    const cfg = readConfig(l.config);
    assert.equal(cfg.accounts.length, 2);
    assert.deepEqual(cfg.accounts[0], {
      id: "default",
      username: "default",
      ig_user_id: FAKE.legacyId,
      ig_access_token: FAKE.legacyToken,
      token_expires_at: null, // unknown expiry — never guessed
    });
    assert.equal(cfg.accounts[1].id, "stud-playz");
    assert.equal(readFileSync(l.env, "utf-8"), envBefore, ".env is never deleted or overwritten");
    assertNoSecrets(l.stdout, l.stderr, r.text);
  } finally {
    await l.stop();
  }
});

test("bad delivery token: 403 and nothing is written", async () => {
  const l = await startListener({});
  try {
    const r = await postResult(l.port, resultBody("WRONG-TOKEN", {
      igUserId: FAKE.aId, igUsername: "stud.playz", accessToken: FAKE.aToken, expiresAt: null,
    }));
    assert.equal(r.status, 403);
    assert.equal(r.json.error, "bad_delivery_token");
    assert.ok(!existsSync(l.config));
    assert.ok(!existsSync(l.env));
  } finally {
    await l.stop();
  }
});

test("missing token: 400 and nothing is written", async () => {
  const l = await startListener({});
  try {
    const r = await postResult(l.port, { deliveryToken: l.deliveryToken, igUserId: FAKE.aId });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "missing_token");
    assert.ok(!existsSync(l.config));
    assert.ok(!existsSync(l.env));
  } finally {
    await l.stop();
  }
});

test("id derivation: dots/underscores become hyphens; no username falls back to ig-<last4>", async () => {
  const l = await startListener({});
  try {
    const r1 = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.aId, igUsername: "Cool_User.99", accessToken: FAKE.aToken, expiresAt: null,
    }));
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.json.account, { id: "cool-user-99", username: "Cool_User.99" });
    const r2 = await postResult(l.port, resultBody(l.deliveryToken, {
      igUserId: FAKE.bId, igUsername: null, accessToken: FAKE.bToken, expiresAt: null,
    }));
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.json.account, { id: "ig-6002", username: "ig-6002" });
    const cfg = readConfig(l.config);
    assert.equal(cfg.accounts.length, 2);
  } finally {
    await l.stop();
  }
});

test("oversized body: 413 and nothing is written", async () => {
  const l = await startListener({});
  try {
    const big = "x".repeat(70000);
    const r = await postResult(l.port, null, JSON.stringify({ deliveryToken: l.deliveryToken, igUserId: FAKE.aId, accessToken: FAKE.aToken, pad: big }));
    assert.equal(r.status, 413);
    assert.ok(!existsSync(l.config));
    assert.ok(!existsSync(l.env));
  } finally {
    await l.stop();
  }
});

test("PNA preflight: OPTIONS answered with Access-Control-Allow-Private-Network", async () => {
  const l = await startListener({});
  try {
    const res = await fetch(`http://127.0.0.1:${l.port}/oauth-result`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://ig-bridge-backend.onrender.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-private-network"), "true");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  } finally { await l.stop(); }
});
