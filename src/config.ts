/**
 * config.ts — reads local config only. No token is ever invented here.
 * Sources, in order: environment variables, then a local `config.json`
 * (git-ignored) if it exists. If nothing is set, the bridge runs in
 * dry-run mode and every tool explains what is missing.
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Folder the bridge is installed in.
 * Normal runs: <install>/dist/*.js, so the install folder is one level up.
 * Single-executable (Node SEA) runs: the executable IS the bridge, so its
 * own folder is the install folder. Detected by process.execPath not being
 * a `node` binary (a SEA exe is named after the app, e.g. bridge.exe).
 * This is the one place that knows the difference; everything else
 * (config.json, .env, uninstall page) resolves through bridgeDir().
 */
export function isSingleExecutable(): boolean {
  const exeBase = basename(process.execPath);
  return exeBase !== "node" && exeBase !== "node.exe";
}

export function bridgeDir(): string {
  // Explicit override (tests, or a user who keeps config elsewhere).
  if (process.env.BRIDGE_HOME) return process.env.BRIDGE_HOME;
  if (isSingleExecutable()) return dirname(process.execPath);
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..");
}

export interface BridgeConfig {
  igUserId: string;
  igAccessToken: string;
  igApiVersion: string;
  dryRun: boolean;
  publicBaseUrl: string;
  /** Short-lived ticket for temp-uploading local files to the backend (MEDIA_UPLOAD_TICKET in .env, set at connect time; 24h / 5 uploads). */
  mediaUploadTicket: string;
  /** Rotating refresh credential (MEDIA_REFRESH_TOKEN in .env, issued at connect; single-use, 30-day sliding expiry) that trades for a fresh upload ticket so the user need not reconnect daily. */
  mediaRefreshToken: string;
  /** Backend that issues temp public URLs for local files. */
  backendUrl: string;
  httpPort: number;
  secretToken: string;
  wakePort: number;
  wakeSecret: string;
  idleTimeoutMinutes: number;
  /** Startup mode saved by set_startup_mode (config.json: startup_mode). Default "on_demand". Read fresh by src/startup.ts on every call — this snapshot is only for startup logs. */
  startupMode: string;
}

function loadLocalJson(): Record<string, string> {
  const candidates = [join(bridgeDir(), "config.json")];
  if (!isSingleExecutable()) {
    // Dev/normal layout also accepts <install>/dist/config.json.
    candidates.push(join(dirname(fileURLToPath(import.meta.url)), "config.json"));
  }
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, "utf-8")) as Record<string, string>;
      } catch {
        return {};
      }
    }
  }
  return {};
}

/** Minimal .env loader — no dependency, avoids pulling dotenv into the tiny bridge. */
function loadDotEnv(): void {
  const p = join(bridgeDir(), ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf-8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

loadDotEnv();
const fileCfg = loadLocalJson();
const get = (k: string) => process.env[k] ?? fileCfg[k] ?? "";

export const config: BridgeConfig = {
  igUserId: get("IG_USER_ID"),
  igAccessToken: get("IG_ACCESS_TOKEN"),
  igApiVersion: get("IG_API_VERSION") || "v21.0",
  dryRun: (get("IG_DRY_RUN") || "true").toLowerCase() !== "false",
  publicBaseUrl: (get("IG_PUBLIC_BASE_URL") || "").replace(/\/$/, ""),
  mediaUploadTicket: get("MEDIA_UPLOAD_TICKET"),
  mediaRefreshToken: get("MEDIA_REFRESH_TOKEN"),
  backendUrl: (get("BRIDGE_BACKEND_URL") || "https://ig-bridge-backend.onrender.com").replace(/\/$/, ""),
  httpPort: Number(get("MCP_HTTP_PORT") || 8788),
  secretToken: get("MCP_SECRET_TOKEN"),
  wakePort: Number(get("WAKE_PORT") || 8787),
  wakeSecret: get("WAKE_SECRET"),
  idleTimeoutMinutes: Number(get("IDLE_TIMEOUT_MINUTES") || 5),
  startupMode: get("STARTUP_MODE") || (fileCfg.startup_mode as string) || "on_demand",
};

export function hasRealCredentials(): boolean {
  return Boolean(config.igUserId && config.igAccessToken);
}

/** True when a live Instagram call is allowed. */
export function canCallLive(): boolean {
  return !config.dryRun && hasRealCredentials();
}

export function credentialsStatus(): string {
  if (config.dryRun) return "dry-run mode (IG_DRY_RUN=true) — no real Instagram call will be made.";
  if (!hasRealCredentials())
    return "no credentials — set IG_USER_ID and IG_ACCESS_TOKEN in .env (see .env.example), or keep IG_DRY_RUN=true for a safe test.";
  return "live mode with credentials set.";
}
