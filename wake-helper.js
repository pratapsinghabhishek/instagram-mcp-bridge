#!/usr/bin/env node
/**
 * wake-helper.js — tiny always-on listener for the Instagram MCP bridge.
 *
 * Purpose: lets a REMOTE AI (ChatGPT web / cloud Muse over Tailscale)
 * wake the full bridge for a short time, without the bridge itself
 * running all day. Local AI (Claude Code / Codex / VS Code) does NOT
 * need this — it launches the bridge directly via stdio.
 *
 * Size: plain Node, zero dependencies. Expected RAM ~5-10 MB.
 * Security: every wake/stop request needs the wake secret (WAKE_SECRET env or
 * the .wake-secret file in this folder). Without it, nothing happens.
 * It listens on all local interfaces (not just loopback) so the Tailscale
 * interface can reach it — that is how a REMOTE AI wakes the bridge.
 * The secret token is the protection: never expose this PC directly to the
 * public internet, use Tailscale only. /status is public but reveals only
 * whether the bridge is running and for how long — no token, no media.
 * It never holds the Instagram token.
 *
 * Endpoints (default port 8787, from WAKE_PORT):
 *   GET  /status  -> { running, uptime, mode }
 *   POST /wake    { "token": "<WAKE_SECRET>" } -> starts dist/index.js --http
 *   POST /stop    { "token": "<WAKE_SECRET>" } -> stops the bridge
 *
 * The bridge itself shuts off after 5 min idle (IDLE_TIMEOUT_MINUTES),
 * so a wake only keeps it alive while it is actually being used.
 *
 * Run:  node wake-helper.js
 * Stop: Ctrl+C, or POST /stop with the token.
 */
import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WAKE_PORT || 8787);
const IDLE_MIN = Number(process.env.IDLE_TIMEOUT_MINUTES || 5);

// Load .env if present (same tiny parser as src/config.ts — no dependency).
const envPath = join(dir, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

let secret = process.env.WAKE_SECRET || "";
const secretFile = join(dir, ".wake-secret");
if (!secret && existsSync(secretFile)) secret = readFileSync(secretFile, "utf-8").trim();
if (!secret) {
  secret = randomBytes(32).toString("hex");
  writeFileSync(secretFile, secret, { mode: 0o600 });
  console.error(`[wake-helper] No WAKE_SECRET set — generated one and saved it to .wake-secret (git-ignored). Copy it into your AI's wake config.`);
}

let child = null;
let startedAt = null;

// Master power switch (config.json bridge_enabled, default ON):
// fresh read per request so flipping it in the app applies here at once.
function bridgeEnabled() {
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
    return !(cfg.bridge_enabled === false || cfg.bridge_enabled === "false" || cfg.bridge_enabled === 0);
  } catch {
    return true; // missing/corrupt config = back-compat default ON
  }
}

function isRunning() {
  return child !== null && child.exitCode === null;
}

function startBridge() {
  if (isRunning()) return { ok: true, already_running: true };
  // Source install: dist/index.js. Packaged binary users use the
  // binary's own --wake mode instead of this file (see src/wake.ts).
  const distEntry = join(dir, "dist", "index.js");
  child = spawn(process.execPath, existsSync(distEntry) ? [distEntry, "--http"] : ["--http"], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, IDLE_TIMEOUT_MINUTES: String(IDLE_MIN) },
  });
  startedAt = Date.now();
  child.on("exit", () => { child = null; startedAt = null; });
  return { ok: true, started: true, note: `Bridge started in HTTP mode. It will shut itself off after ${IDLE_MIN} min idle.` };
}

function stopBridge() {
  if (!isRunning()) return { ok: true, already_stopped: true };
  child.kill("SIGTERM");
  return { ok: true, stopped: true };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 1024 * 1024) { // wake/stop bodies are one small JSON object
        req.destroy();
        reject(new Error("body_too_big"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// Brute-force guard (added in the 2026-12-03 security audit): the wake
// secret is 256-bit, so guessing it is infeasible — but without any limit
// an attacker on the same network could hammer /wake forever. After 5
// wrong tokens from one IP, block that IP for 60 seconds.
const failedWake = new Map(); // ip -> { count, blockedUntil }
function wakeBlocked(ip) {
  const e = failedWake.get(ip);
  return e && e.blockedUntil > Date.now();
}
function noteWakeFailure(ip) {
  const e = failedWake.get(ip) || { count: 0, blockedUntil: 0 };
  e.count += 1;
  if (e.count >= 5) {
    e.blockedUntil = Date.now() + 60_000;
    e.count = 0;
  }
  failedWake.set(ip, e);
}
function noteWakeSuccess(ip) {
  failedWake.delete(ip);
}

const server = createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  try {
    if (req.method === "GET" && req.url === "/status") {
      const enabled = bridgeEnabled();
      return send(200, { ok: true, bridge_enabled: enabled, enabled, running: isRunning(), uptime_seconds: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0, idle_timeout_minutes: IDLE_MIN });
    }
    if ((req.method === "POST" && req.url === "/wake") || (req.method === "POST" && req.url === "/stop")) {
      const ip = req.socket.remoteAddress || "unknown";
      if (wakeBlocked(ip)) return send(429, { ok: false, error: "Too many wrong tokens — try again in a minute." });
      const body = await readBody(req);
      if (body.token !== secret) {
        noteWakeFailure(ip);
        return send(401, { ok: false, error: "Wrong or missing wake token." });
      }
      noteWakeSuccess(ip);
      if (req.url === "/wake" && !bridgeEnabled()) {
        return send(403, { ok: false, bridge_enabled: false, error: "Bridge is OFF — open the Instagram Posting MCP Bridge app and turn it on, then try again." });
      }
      return send(200, req.url === "/wake" ? startBridge() : stopBridge());
    }
    return send(404, { ok: false, error: "Use GET /status, POST /wake, or POST /stop." });
  } catch (e) {
    return send(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.error(`[wake-helper] Listening on :${PORT} (all interfaces, so Tailscale can reach it) — tiny listener only (~5-10 MB). Wake/stop need the secret token. Never expose this PC directly to the public internet; Tailscale only. The full bridge starts only on demand and auto-stops after ${IDLE_MIN} min idle.`);
});
