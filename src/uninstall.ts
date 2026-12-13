/**
 * uninstall.ts — the easy-uninstall flow for the Instagram Posting MCP bridge.
 *
 * SAFETY RULE (the whole point of this file):
 * Nothing here deletes anything on its own. The MCP tool `request_uninstall`
 * only creates a one-time token and returns the local uninstall page URL.
 * A human must then, in their own browser:
 *   Step 1 — click "Yes" on "Do you want to uninstall this?"
 *   Step 2 — (optional feedback) click the final "Uninstall" button.
 * Only that final browser click calls the uninstall endpoint, which
 * consumes the one-time token. An AI calling the MCP tool alone can
 * never uninstall the bridge. The token expires after 15 minutes and
 * is single-use.
 *
 * What uninstalling does (after the final click):
 *  1. The caller first disables web-AI access server-side, best
 *     effort (relay.disable()), so connected web AIs are revoked
 *     even though this PC is about to stop polling.
 *  2. Removes BOTH auto-start entries (wake helper + web relay):
 *     Windows HKCU Run values + Start Menu shortcut; macOS both
 *     LaunchAgent plists; Linux both autostart .desktop files and
 *     any systemd user units. Missing = skipped.
 *  3. Deletes secret/config files (.env, config.json, .wake-secret)
 *     from the app-data settings folder — and any legacy copies
 *     beside the program file — ONLY if the user ticked
 *     "Also delete my Instagram token and settings" on Step 2
 *     (ticked by default). Without that explicit choice the settings
 *     folder is kept untouched, so a reinstall reconnects instantly.
 *     The token is never uploaded anywhere.
 *  4. Shows the final page: "Thank you for using us".
 *
 * Feedback is optional, local-only, and never uploaded. It is written
 * to uninstall-feedback.json in the settings folder.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  configDir as configSettingsDir, ensureParentDir, installDir as configInstallDir,
} from "./config.js";
import { MAC_RELAY_LABEL, MAC_WAKE_LABEL, WIN_RELAY_VALUE, WIN_RUN_KEY, WIN_WAKE_VALUE } from "./startup.js";

export const UNINSTALL_PORT = Number(process.env.UNINSTALL_PORT || 8790);
export const UNINSTALL_TOKEN_TTL_MS = 15 * 60_000; // 15 minutes
export const THANK_YOU_MESSAGE = "Thank you for using us";

/** Settings folder (app-data for the downloaded program) — src/config.ts. */
export function bridgeDir(): string {
  return configSettingsDir();
}

function requestFile(): string {
  return join(bridgeDir(), ".uninstall-request.json");
}

export interface UninstallRequest {
  token: string;
  createdAt: number;
  expiresAt: number;
  reason?: string;
  used: boolean;
}

/** Create a one-time uninstall request. Deletes nothing. */
export function createUninstallRequest(reason?: string): { token: string; url: string; expiresAt: number } {
  const token = randomBytes(24).toString("hex");
  const now = Date.now();
  const req: UninstallRequest = {
    token,
    createdAt: now,
    expiresAt: now + UNINSTALL_TOKEN_TTL_MS,
    reason: reason || "",
    used: false,
  };
  ensureParentDir(requestFile());
  writeFileSync(requestFile(), JSON.stringify(req, null, 2), { mode: 0o600 });
  return {
    token,
    url: `http://127.0.0.1:${UNINSTALL_PORT}/uninstall.html?token=${token}`,
    expiresAt: req.expiresAt,
  };
}

export function loadUninstallRequest(): UninstallRequest | null {
  const p = requestFile();
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as UninstallRequest;
  } catch {
    return null;
  }
}

/** Check a token without consuming it (used by the page to show Step 1). */
export function isValidUninstallToken(token: string): boolean {
  const req = loadUninstallRequest();
  if (!req || req.used) return false;
  if (req.token !== token) return false;
  if (Date.now() > req.expiresAt) return false;
  return true;
}

/** Consume the token (single-use). Returns false if invalid/expired/used. */
export function consumeUninstallToken(token: string): boolean {
  if (!isValidUninstallToken(token)) return false;
  const req = loadUninstallRequest()!;
  req.used = true;
  writeFileSync(requestFile(), JSON.stringify(req, null, 2), { mode: 0o600 });
  return true;
}

export interface UninstallResult {
  ok: boolean;
  message: string;
  removed: string[];
  kept: string[];
  feedbackRecorded: boolean;
}

export interface UninstallOptions {
  deleteToken: boolean;
  feedbackReason?: string;
  feedbackText?: string;
  /** Test seams / explicit folders. */
  platform?: NodeJS.Platform;
  home?: string;
  settingsDir?: string;
  installDir?: string;
  appDataDir?: string;
  /** Result of the caller's best-effort server-side relay disable. */
  relayDisable?: "disabled" | "failed" | "not_enabled";
  /** Injectable command runner (tests capture the reg deletes). */
  runCommand?: (file: string, args: string[]) => void;
}

function removeIfExists(path: string, removed: string[], label: string): void {
  if (existsSync(path)) {
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(label);
    } catch {
      // Best effort — a file in use on Windows is reported, not fatal.
      removed.push(`${label} (could not remove — it may be in use; delete it by hand: ${path})`);
    }
  }
}

function removeAutoStart(removed: string[], opts: UninstallOptions): void {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const run = opts.runCommand ?? ((file: string, args: string[]) => {
    execFile(file, args, { windowsHide: true }, () => { /* best effort */ });
  });
  if (platform === "win32") {
    for (const value of [WIN_WAKE_VALUE, WIN_RELAY_VALUE]) {
      run("reg", ["delete", WIN_RUN_KEY, "/v", value, "/f"]);
    }
    removed.push("Windows auto-start entries for the wake helper and web relay (removal requested)");
    const appData = opts.appDataDir ?? process.env.APPDATA ?? join(home, "AppData", "Roaming");
    const startMenu = join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Instagram MCP Bridge.lnk");
    removeIfExists(startMenu, removed, "Start Menu shortcut");
  } else if (platform === "darwin") {
    removeIfExists(join(home, "Library", "LaunchAgents", `${MAC_WAKE_LABEL}.plist`), removed, "macOS LaunchAgent (wake helper auto-start)");
    removeIfExists(join(home, "Library", "LaunchAgents", `${MAC_RELAY_LABEL}.plist`), removed, "macOS LaunchAgent (web relay auto-start)");
  } else {
    removeIfExists(join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"), removed, "Linux autostart entry (wake helper)");
    removeIfExists(join(home, ".config", "autostart", "instagram-mcp-bridge-relay.desktop"), removed, "Linux autostart entry (web relay)");
    removeIfExists(join(home, ".config", "systemd", "user", "instagram-mcp-bridge.service"), removed, "Linux systemd user unit (wake helper)");
    removeIfExists(join(home, ".config", "systemd", "user", "instagram-mcp-bridge-relay.service"), removed, "Linux systemd user unit (web relay)");
  }
}

/**
 * Perform the uninstall. Call ONLY from the local uninstall page's final
 * button, after consumeUninstallToken() has succeeded. Never call this
 * from an MCP tool directly.
 */
export function performUninstall(opts: UninstallOptions): UninstallResult {
  const settings = opts.settingsDir ?? bridgeDir();
  const install = opts.installDir ?? configInstallDir();
  const removed: string[] = [];
  const kept: string[] = [];
  let feedbackRecorded = false;

  // Optional feedback — local only, never uploaded.
  if (opts.feedbackReason || opts.feedbackText) {
    try {
      const p = join(settings, "uninstall-feedback.json");
      ensureParentDir(p);
      writeFileSync(
        p,
        JSON.stringify(
          { reason: opts.feedbackReason || "", text: opts.feedbackText || "", at: new Date().toISOString() },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      feedbackRecorded = true;
    } catch {
      feedbackRecorded = false;
    }
  }

  // 0. Web-AI access: the caller disables it server-side first.
  if (opts.relayDisable === "disabled") {
    removed.push("Web AI access disabled and connected web AIs revoked on the server");
  } else if (opts.relayDisable === "failed") {
    kept.push(
      "Web AI access could not be revoked on the server (no connection?) — it stays unreachable while this PC is not running the bridge. " +
      "If you reinstall later, turn Web AI access on and off once while online to complete the revocation.",
    );
  }

  // 1. Stop auto-start first, so nothing comes back after a reboot.
  removeAutoStart(removed, opts);

  // 2. Temporary GUI uploads and the consumed request always go.
  removeIfExists(join(settings, ".gui-uploads"), removed, "Temporary dashboard uploads");
  removeIfExists(join(settings, ".uninstall-request.json"), removed, "Uninstall request (single-use token used up)");
  removed.push("Bridge, wake helper and web relay stopped (server exits after this response)");

  // 3. Secrets / settings — ONLY with the user's explicit tick.
  if (opts.deleteToken) {
    for (const [file, label] of [
      [".env", "Instagram token file (.env)"],
      ["config.json", "Local settings (config.json)"],
      [".wake-secret", "Wake secret (.wake-secret)"],
    ] as const) {
      removeIfExists(join(settings, file), removed, label);
      // Legacy beside-the-program copies hold the same secrets; a
      // full delete must not leave a stale token behind there.
      if (install !== settings) {
        removeIfExists(join(install, file), removed, `${label} (old copy next to the program file)`);
      }
    }
  } else {
    kept.push(
      `Your Instagram token and settings in ${settings} (you chose to keep them — reinstalling will reconnect instantly; ` +
      `delete that folder by hand if you change your mind)`,
    );
  }

  // 4. The program file itself: a running program cannot delete its
  // own file on Windows, so say so honestly instead of pretending.
  kept.push(
    `Program file in ${install} — delete it (and uninstall.html next to it) by hand to finish; ` +
    `on Windows a running program cannot delete its own files.`,
  );
  if (feedbackRecorded) kept.push(`uninstall-feedback.json in ${settings} (your feedback, local only)`);

  return { ok: true, message: THANK_YOU_MESSAGE, removed, kept, feedbackRecorded };
}

/** Folder holding the program file, for the installer/manual cleanup. */
export function installFolder(): string {
  return configInstallDir();
}

export function uninstallPagePath(): string {
  const install = configInstallDir();
  const candidates = [
    join(install, "uninstall.html"),
    join(install, "dist", "uninstall.html"),
    join(bridgeDir(), "uninstall.html"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}
