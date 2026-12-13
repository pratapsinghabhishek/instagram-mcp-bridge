/**
 * config.ts — reads local config only. No token is ever invented here.
 * Sources, in order: environment variables, then a local `config.json`
 * if it exists. If nothing is set, the bridge runs in dry-run mode and
 * every tool explains what is missing.
 *
 * WHERE SETTINGS LIVE (persistence across updates):
 *   - Downloaded single-file program (Node SEA): a per-user app-data
 *     folder that does NOT move when the user downloads a newer program
 *     file into a different folder:
 *       Windows: %APPDATA%\InstagramPostingBridge
 *       macOS:   ~/Library/Application Support/InstagramPostingBridge
 *       Linux:   $XDG_CONFIG_HOME/instagram-posting-bridge
 *                (or ~/.config/instagram-posting-bridge)
 *     So updating = replace the program file anywhere; the Instagram
 *     connection, relay identity and startup mode survive, with no
 *     reconnect. First run of a new build migrates a legacy
 *     config.json/.env that sat beside the old program file (copy,
 *     never move, never overwrite an existing app-data config).
 *   - Developer/source runs (`node dist/index.js`): the repo folder,
 *     exactly as before, so existing dev setups and tests are
 *     unaffected.
 *   - Overrides: BRIDGE_CONFIG_DIR (preferred) or the older
 *     BRIDGE_HOME, either one wins over both of the above (tests).
 *
 * `installDir()` is where the program itself lives (beside-exe files
 * such as uninstall.html / a bundled ffprobe, and dist/ in dev).
 * `configDir()` is where settings live. `bridgeDir()` is kept as a
 * backwards-compatible alias for configDir() — every settings path
 * (config.json, .env, .wake-secret, GUI uploads, uninstall request)
 * resolves through it.
 */
import {
  readFileSync, existsSync, mkdirSync, copyFileSync, chmodSync, constants, lstatSync,
} from "node:fs";
import { join, dirname, basename, posix, win32, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export interface PathResolutionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  sea?: boolean;
  execPath?: string;
  /** Repo folder for dev runs (defaults to this package's root). */
  devDir?: string;
}

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

function homeFor(opts: PathResolutionOptions): string {
  const env = opts.env ?? process.env;
  return opts.home ?? env.HOME ?? env.USERPROFILE ?? homedir();
}

/**
 * True for the downloaded single-file program. Detected by
 * process.execPath not being a `node` binary (a SEA program is named
 * after the app, e.g. instagram-mcp-bridge-v1.1.0-win-x64.exe).
 */
export function isSingleExecutable(execPath: string = process.execPath): boolean {
  const exeBase = basename(execPath);
  return exeBase !== "node" && exeBase !== "node.exe";
}

/** Folder the program itself lives in (exe folder, or repo root in dev). */
export function installDir(opts: PathResolutionOptions = {}): string {
  const sea = opts.sea ?? isSingleExecutable(opts.execPath);
  if (sea) return dirname(opts.execPath ?? process.execPath);
  if (opts.devDir) return opts.devDir;
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..");
}

/** Per-OS app-data settings folder for the downloaded program. */
export function appDataConfigDir(opts: PathResolutionOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = homeFor(opts);
  if (platform === "win32") {
    const appData = env.APPDATA || joinFor(platform, home, "AppData", "Roaming");
    return joinFor(platform, appData, "InstagramPostingBridge");
  }
  if (platform === "darwin") {
    return joinFor(platform, home, "Library", "Application Support", "InstagramPostingBridge");
  }
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : joinFor(platform, home, ".config");
  return joinFor(platform, base, "instagram-posting-bridge");
}

/** Resolve the settings folder. Pure — no filesystem access. */
export function resolveConfigDir(opts: PathResolutionOptions = {}): string {
  const env = opts.env ?? process.env;
  if (env.BRIDGE_CONFIG_DIR) return env.BRIDGE_CONFIG_DIR;
  if (env.BRIDGE_HOME) return env.BRIDGE_HOME; // legacy override name
  const sea = opts.sea ?? isSingleExecutable(opts.execPath);
  if (sea) return appDataConfigDir(opts);
  return installDir(opts); // dev: repo-local, unchanged behaviour
}

export function configDir(): string {
  return resolveConfigDir();
}

/** Backwards-compatible alias: the settings folder (see header). */
export function bridgeDir(): string {
  return configDir();
}

export function configJsonPath(dir: string = configDir()): string {
  return join(dir, "config.json");
}

export function dotEnvPath(dir: string = configDir()): string {
  return join(dir, ".env");
}

/** Create the settings folder (owner-only where the OS supports it).
 *  A pre-existing symlink at the settings path is refused: settings
 *  (which can hold tokens) must not be silently redirected into a
 *  folder someone else chose, and chmod must not land on its target. */
export function ensureConfigDir(dir: string = configDir()): string {
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      throw new Error(`Settings folder ${dir} is a symbolic link — refusing to store settings through it. Remove the link or point BRIDGE_CONFIG_DIR at a real folder.`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows: best-effort */ }
  return dir;
}

function pathExistsNoFollow(p: string): boolean {
  try { lstatSync(p); return true; } catch { return false; }
}

/** Create the parent folder of a settings file before writing it. */
export function ensureParentDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
}

export interface LegacyMigrationResult {
  migrated: boolean;
  copied: string[];
  reason: "copied" | "existing-config" | "no-legacy-config" | "same-folder" | "failed";
  error?: string;
}

/**
 * One-time migration from the old beside-the-program layout.
 * Copies (never moves) config.json and, if present, .env from
 * `legacyDir` into `targetDir`, 0600, only when the target has no
 * config.json yet. An existing app-data config is never overwritten,
 * and the legacy files are left in place as a backup.
 */
export function migrateLegacyConfig(opts: {
  targetDir: string;
  legacyDir: string;
}): LegacyMigrationResult {
  const { targetDir, legacyDir } = opts;
  if (targetDir === legacyDir) return { migrated: false, copied: [], reason: "same-folder" };
  // lstat (no-follow): even a dangling symlink at the target counts as
  // existing settings and is never written through.
  if (pathExistsNoFollow(join(targetDir, "config.json"))) {
    return { migrated: false, copied: [], reason: "existing-config" };
  }
  if (!existsSync(join(legacyDir, "config.json"))) {
    return { migrated: false, copied: [], reason: "no-legacy-config" };
  }
  const copied: string[] = [];
  try {
    ensureConfigDir(targetDir);
    for (const name of ["config.json", ".env"] as const) {
      const src = join(legacyDir, name);
      const dest = join(targetDir, name);
      if (!existsSync(src) || pathExistsNoFollow(dest)) continue;
      // Never copy through a symlinked legacy file: beside-the-program
      // folders (Downloads etc.) are exactly where a planted link could
      // pull an unrelated file's contents into the settings folder.
      if (lstatSync(src).isSymbolicLink()) {
        throw new Error(`${name} next to the program is a symbolic link — not copying it. Copy the real file into ${targetDir} yourself, or reconnect Instagram once.`);
      }
      // COPYFILE_EXCL: even a race can never overwrite existing settings.
      copyFileSync(src, dest, constants.COPYFILE_EXCL);
      try { chmodSync(dest, 0o600); } catch { /* Windows: best-effort */ }
      copied.push(name);
    }
  } catch (e) {
    return {
      migrated: copied.includes("config.json"),
      copied,
      reason: "failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
  return { migrated: copied.includes("config.json"), copied, reason: "copied" };
}

// First run of the downloaded program: create the app-data settings
// folder and migrate any beside-the-program settings into it, before
// anything reads config. Dev runs and explicit overrides are untouched.
// A failure here must never stop the bridge from starting — worst case
// it behaves like a fresh install and the user reconnects once.
export const legacyMigration: LegacyMigrationResult | null = (() => {
  if (!isSingleExecutable()) return null;
  if (process.env.BRIDGE_CONFIG_DIR || process.env.BRIDGE_HOME) return null;
  try {
    const target = configDir();
    const result = migrateLegacyConfig({ targetDir: target, legacyDir: installDir() });
    ensureConfigDir(target);
    if (result.migrated) {
      console.error(
        `[instagram-mcp-bridge] Your existing settings were copied to ${target} ` +
        `(${result.copied.join(", ")}), so future updates keep your Instagram connection ` +
        `even if the program file moves. The old files next to the program were left as a backup.`,
      );
    } else if (result.reason === "failed") {
      console.error(
        `[instagram-mcp-bridge] Could not copy your old settings into ${target} (${result.error}). ` +
        `If the dashboard shows no account, copy config.json and .env from next to the program file into that folder, or reconnect Instagram once.`,
      );
    }
    return result;
  } catch {
    return null;
  }
})();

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
  const candidates = [configJsonPath()];
  if (!isSingleExecutable() && !process.env.BRIDGE_CONFIG_DIR && !process.env.BRIDGE_HOME) {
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
  const p = dotEnvPath();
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
    return "no credentials — connect Instagram in the dashboard (double-click the bridge), or set IG_USER_ID and IG_ACCESS_TOKEN in .env in the settings folder. Settings folder: " + configDir();
  return "live mode with credentials set.";
}
