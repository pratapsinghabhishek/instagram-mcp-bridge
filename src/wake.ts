/**
 * wake.ts — the tiny always-on wake listener, built into the bridge
 * binary (`--wake` mode) so download users need no extra files.
 *
 * Before this, auto-start pointed at wake-helper.js, which is NOT in
 * the single-file download, and that helper spawned dist/index.js,
 * which download users also don't have — auto-start was broken for
 * exactly the users it was for. Now:
 *   - startup entries run `<binary> --wake` (see startup.ts)
 *   - the wake listener spawns `<binary> --http` (SEA) or
 *     `node dist/index.js --http` (source install)
 * wake-helper.js stays as a dev fallback with the same behaviour.
 *
 * Security (unchanged from wake-helper.js): wake/stop need the wake
 * secret (WAKE_SECRET env/.env or the .wake-secret file in the
 * settings folder, generated 0600 if absent); 5 wrong tokens from one IP
 * block that IP for 60s; /status reveals only running/uptime and
 * whether the master power switch is on; the Instagram token is
 * never held here. Listens on all interfaces so Tailscale can reach
 * it — never expose the PC to the public internet directly.
 *
 * SCHEDULED STORIES: the wake helper holds no Instagram token and
 * cannot post itself, but it checks the local scheduled-story queue
 * (config.json) every minute and spawns the full bridge when a
 * story is due — the bridge's own ticker then publishes it. That
 * is what makes a scheduled story go out on time with the
 * dashboard closed, as long as auto-start is on and the PC is on.
 * While the master switch is OFF nothing is spawned (the story
 * stays queued and publishes late after turn-on).
 *
 * MASTER POWER: /wake is refused while bridge_enabled is false in
 * config.json (fresh read per request — flipping it in the app takes
 * effect here immediately). /stop still works while OFF: stopping
 * is always safe.
 */
import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { configDir, config, ensureParentDir, installDir, isSingleExecutable } from "./config.js";
import { isBridgeEnabled, BRIDGE_OFF_ERROR, SCHEDULED_POSTS_CAVEAT } from "./power.js";
import { hasDueScheduledStory } from "./scheduled-stories.js";

/** How to launch the full bridge in HTTP mode from this install. */
export function bridgeHttpCommand(dir: string = installDir()): { file: string; args: string[] } {
  if (isSingleExecutable()) return { file: process.execPath, args: ["--http"] };
  return { file: process.execPath, args: [join(dir, "dist", "index.js"), "--http"] };
}

export interface WakeOptions {
  port?: number;
  dir?: string;
  /** Test seam: replace the bridge spawn. */
  spawnBridge?: () => ChildProcess;
  /** Scheduled-story due-check interval (default 60s; tests shorten it). */
  storyCheckMs?: number;
  log?: (msg: string) => void;
}

export function startWakeHelper(opts: WakeOptions = {}): Server {
  const dir = opts.dir ?? configDir();
  const port = opts.port ?? config.wakePort;
  const idleMin = config.idleTimeoutMinutes;
  const log = opts.log ?? ((m: string) => console.error(m));

  let secret = config.wakeSecret || process.env.WAKE_SECRET || "";
  const secretFile = join(dir, ".wake-secret");
  if (!secret && existsSync(secretFile)) secret = readFileSync(secretFile, "utf-8").trim();
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    ensureParentDir(secretFile);
    writeFileSync(secretFile, secret, { mode: 0o600 });
    log(`[wake-helper] No WAKE_SECRET set — generated one and saved it to ${secretFile}. Copy it into your AI's wake config.`);
  }

  let child: ChildProcess | null = null;
  let startedAt: number | null = null;
  const isRunning = () => child !== null && child.exitCode === null;

  function startBridge() {
    if (isRunning()) return { ok: true, already_running: true };
    if (opts.spawnBridge) {
      child = opts.spawnBridge();
    } else {
      const cmd = bridgeHttpCommand();
      child = spawn(cmd.file, cmd.args, {
        cwd: installDir(),
        stdio: "inherit",
        env: { ...process.env, IDLE_TIMEOUT_MINUTES: String(idleMin) },
      });
    }
    startedAt = Date.now();
    child.on("exit", () => { child = null; startedAt = null; });
    return { ok: true, started: true, note: `Bridge started in HTTP mode. It will shut itself off after ${idleMin} min idle.` };
  }

  function stopBridge() {
    if (!isRunning()) return { ok: true, already_stopped: true };
    child!.kill("SIGTERM");
    return { ok: true, stopped: true };
  }

  // Brute-force guard (2026-12-03 security audit): 5 wrong tokens
  // from one IP -> that IP is blocked for 60 seconds.
  const failed = new Map<string, { count: number; blockedUntil: number }>();
  const blocked = (ip: string) => (failed.get(ip)?.blockedUntil ?? 0) > Date.now();
  function noteFailure(ip: string) {
    const e = failed.get(ip) ?? { count: 0, blockedUntil: 0 };
    e.count += 1;
    if (e.count >= 5) { e.blockedUntil = Date.now() + 60_000; e.count = 0; }
    failed.set(ip, e);
  }

  const server = createServer(async (req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "GET" && req.url === "/status") {
        const bridgeEnabled = isBridgeEnabled(join(dir, "config.json"));
        return send(200, {
          ok: true,
          bridge_enabled: bridgeEnabled,
          enabled: bridgeEnabled,
          running: isRunning(),
          uptime_seconds: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0,
          idle_timeout_minutes: idleMin,
        });
      }
      if (req.method === "POST" && (req.url === "/wake" || req.url === "/stop")) {
        const ip = req.socket.remoteAddress || "unknown";
        if (blocked(ip)) return send(429, { ok: false, error: "Too many wrong tokens — try again in a minute." });
        const body = await readJsonBody(req);
        if (body.token !== secret) {
          noteFailure(ip);
          return send(401, { ok: false, error: "Wrong or missing wake token." });
        }
        failed.delete(ip);
        if (req.url === "/wake" && !isBridgeEnabled(join(dir, "config.json"))) {
          return send(403, { ok: false, bridge_enabled: false, error: BRIDGE_OFF_ERROR, note: SCHEDULED_POSTS_CAVEAT });
        }
        return send(200, req.url === "/wake" ? startBridge() : stopBridge());
      }
      return send(404, { ok: false, error: "Use GET /status, POST /wake, or POST /stop." });
    } catch {
      return send(400, { ok: false, error: "Bad request body." });
    }
  });

  // Scheduled-story due check: spawn the bridge (its ticker
  // publishes the story). Never while OFF; never a second bridge.
  const storyTimer = setInterval(() => {
    try {
      const cfg = join(dir, "config.json");
      if (!isRunning() && isBridgeEnabled(cfg) && hasDueScheduledStory({ configPath: cfg })) {
        log("[wake-helper] A scheduled story is due — starting the bridge to publish it.");
        startBridge();
      }
    } catch { /* unreadable queue: next check retries */ }
  }, opts.storyCheckMs ?? 60_000);
  storyTimer.unref?.();
  server.on("close", () => clearInterval(storyTimer));

  server.listen(port, "0.0.0.0", () => {
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    log(`[wake-helper] Listening on :${actual} (all interfaces, so Tailscale can reach it) — tiny listener only (~5-10 MB). Wake/stop need the secret token. Never expose this PC directly to the public internet; Tailscale only. The full bridge starts only on demand and auto-stops after ${idleMin} min idle.`);
  });
  return server;
}

function readJsonBody(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1024 * 1024) { req.destroy(); reject(new Error("body_too_big")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}
