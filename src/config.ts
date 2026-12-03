/**
 * config.ts — reads local config only. No token is ever invented here.
 * Sources, in order: environment variables, then a local `config.json`
 * (git-ignored) if it exists. If nothing is set, the bridge runs in
 * dry-run mode and every tool explains what is missing.
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface BridgeConfig {
  igUserId: string;
  igAccessToken: string;
  igApiVersion: string;
  dryRun: boolean;
  publicBaseUrl: string;
  httpPort: number;
  secretToken: string;
  wakePort: number;
  wakeSecret: string;
  idleTimeoutMinutes: number;
  /** Startup mode saved by set_startup_mode (config.json: startup_mode). Default "on_demand". Read fresh by src/startup.ts on every call — this snapshot is only for startup logs. */
  startupMode: string;
}

function loadLocalJson(): Record<string, string> {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(dir, "..", "config.json"), join(dir, "config.json")]) {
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
  const dir = dirname(fileURLToPath(import.meta.url));
  const p = join(dir, "..", ".env");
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
