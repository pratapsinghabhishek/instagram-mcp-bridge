/**
 * power.ts — master power switch for the whole bridge.
 *
 * `bridge_enabled` in config.json (default true for back-compat: a
 * missing flag, a missing file, or an unreadable file all mean ON —
 * only an explicit `false` turns the bridge off, so existing installs
 * keep working untouched).
 *
 * Fresh read on EVERY decision, never cached: the GUI, a stdio MCP
 * process, the headless relay and the wake helper are separate
 * processes, so flipping the switch in the app must take effect in
 * the others on their very next tool call / poll / wake — no restart.
 *
 * When OFF:
 *  - every MCP tool is refused except list_accounts + bridge_status
 *    (see the wrapper in tools.ts), so an AI can still explain why;
 *  - the GUI refuses /api/post-reel and /api/test-read;
 *  - the web relay stops polling (and resumes when turned back on);
 *  - the wake helper refuses /wake; `--relay` exits 0.
 * Turning the bridge off does NOT cancel posts already scheduled
 * with Meta — that caveat is part of every status text below.
 */
import { existsSync, readFileSync, writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { configJsonPath, ensureParentDir } from "./config.js";
import { renameSyncWithFallback } from "./fs-utils.js";

export const BRIDGE_OFF_ERROR =
  "Bridge is OFF — open the Instagram Posting MCP Bridge app and turn it on, then try again. " +
  "Nothing was posted and no Instagram call was made.";

export const SCHEDULED_POSTS_CAVEAT =
  "Note: turning the bridge OFF does not cancel posts already scheduled with Meta/Instagram — " +
  "those may still publish at their scheduled time. Cancel them in the Instagram app if needed.";

/**
 * Read config.json as an object. Missing file → {}. With `strict`,
 * a corrupt/non-object file throws (writers must never overwrite a
 * config they cannot parse — it may hold the user's accounts);
 * without it, corrupt reads as {} (decision paths fail open to the
 * back-compat default, exactly like accounts.ts).
 */
export function readBridgeConfig(
  configPath: string = configJsonPath(),
  opts: { strict?: boolean } = {},
): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
  } catch {
    if (opts.strict) {
      throw new Error(
        `config.json could not be read (invalid JSON). Nothing was changed — please check the settings file at ${configPath}.`,
      );
    }
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (opts.strict) {
      throw new Error(`config.json is not a JSON object. Nothing was changed — please check the settings file at ${configPath}.`);
    }
    return {};
  }
  return parsed as Record<string, unknown>;
}

/**
 * Atomic config.json rewrite (random temp name + O_EXCL + rename),
 * 0600, preserving every key the caller kept in `cfg`. The random
 * temp name means a pre-planted symlink cannot redirect a write
 * that may contain tokens.
 */
export function writeBridgeConfigAtomic(
  configPath: string,
  cfg: Record<string, unknown>,
): void {
  ensureParentDir(configPath);
  const tmp = `${configPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSyncWithFallback(tmp, configPath);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  }
  try { chmodSync(configPath, 0o600); } catch { /* Windows: best-effort */ }
}

/**
 * Is the bridge on? Fresh read of config.json on every call.
 * Only an explicit false (boolean false, or a hand-edited "false"/0)
 * means OFF; anything else — including a missing flag on an old
 * install — means ON.
 */
export function isBridgeEnabled(configPath: string = configJsonPath()): boolean {
  const v = readBridgeConfig(configPath).bridge_enabled;
  return !(v === false || v === "false" || v === 0);
}

/** Persist the master switch, preserving every other config key. */
export function setBridgeEnabled(
  enabled: boolean,
  configPath: string = configJsonPath(),
): { bridge_enabled: boolean } {
  const cfg = readBridgeConfig(configPath, { strict: true });
  cfg.bridge_enabled = enabled;
  writeBridgeConfigAtomic(configPath, cfg);
  return { bridge_enabled: enabled };
}

export interface BridgePowerStatus {
  bridge_enabled: boolean;
  /** Alias for clients that just want `enabled`. */
  enabled: boolean;
  status: string;
  note: string;
}

/** Status payload shared by bridge_status, /api/power and wake /status. */
export function bridgePowerStatus(configPath: string = configJsonPath()): BridgePowerStatus {
  const enabled = isBridgeEnabled(configPath);
  return {
    bridge_enabled: enabled,
    enabled,
    status: enabled
      ? "Bridge is ON — your AI can post and read through it (posting follows your approval mode: ask, draft or auto)."
      : "Bridge is OFF — no AI can post or read through it. Open the Instagram Posting MCP Bridge app and turn it on to use it again.",
    note: SCHEDULED_POSTS_CAVEAT,
  };
}
