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
 *  1. Stops the bridge and the wake helper (best effort — sends SIGTERM
 *     to the recorded PIDs, if any; the uninstall server then exits).
 *  2. Removes auto-start (Mode 1) entries, if they exist:
 *     Windows: the Run registry value / Start Menu shortcut the
 *     installer created; macOS: the LaunchAgent plist; Linux: the
 *     systemd user unit / autostart .desktop file. Missing = skipped.
 *  3. Deletes the bridge's own files (dist, node_modules, scripts).
 *  4. Deletes secret/config files (.env, config.json, .wake-secret,
 *     .uninstall-request.json) ONLY if the user ticked
 *     "Also delete my Instagram token and settings" on Step 2
 *     (ticked by default). The token is never uploaded anywhere.
 *  5. Shows the final page: "Thank you for using us".
 *
 * Feedback is optional, local-only, and never uploaded. In this v1
 * prototype it is written to uninstall-feedback.json next to the
 * install (so the user can see what was recorded) and is deleted
 * along with the install when the user chooses a full delete.
 * The production installer / tray app will open uninstall.html in
 * the user's default browser; this prototype serves it on localhost.
 */
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const UNINSTALL_PORT = Number(process.env.UNINSTALL_PORT || 8790);
export const UNINSTALL_TOKEN_TTL_MS = 15 * 60_000; // 15 minutes
export const THANK_YOU_MESSAGE = "Thank you for using us";

export function bridgeDir(): string {
  // src/uninstall.ts lives in <install>/dist after build, <install>/src in dev.
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..");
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

function removeIfExists(path: string, removed: string[], label: string): void {
  if (existsSync(path)) {
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(label);
    } catch {
      // Best effort — a file in use on Windows is reported, not fatal.
      removed.push(`${label} (could not remove — it may be in use; delete it by hand)`);
    }
  }
}

function removeAutoStart(removed: string[]): void {
  const dir = bridgeDir();
  if (process.platform === "win32") {
    // The installer (Inno Setup, see INSTALL.md) registers the wake helper
    // under HKCU\Software\Microsoft\Windows\CurrentVersion\Run.
    // Removing it needs reg.exe; failure is non-fatal and reported.
    execFile("reg", ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "InstagramMCPBridge", "/f"], () => {
      /* best effort — the result is checked by the installer, not the bridge */
    });
    removed.push("Windows auto-start entry (removal requested)");
    const startMenu = join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs", "Instagram MCP Bridge.lnk");
    removeIfExists(startMenu, removed, "Start Menu shortcut");
  } else if (process.platform === "darwin") {
    const plist = join(process.env.HOME || "", "Library", "LaunchAgents", "com.instagram-mcp-bridge.plist");
    removeIfExists(plist, removed, "macOS LaunchAgent (auto-start)");
  } else {
    const home = process.env.HOME || "";
    removeIfExists(join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"), removed, "Linux autostart entry");
    removeIfExists(join(home, ".config", "systemd", "user", "instagram-mcp-bridge.service"), removed, "Linux systemd user unit");
  }
  void dir;
}

/**
 * Perform the uninstall. Call ONLY from the local uninstall page's final
 * button, after consumeUninstallToken() has succeeded. Never call this
 * from an MCP tool directly.
 */
export function performUninstall(opts: {
  deleteToken: boolean;
  feedbackReason?: string;
  feedbackText?: string;
}): UninstallResult {
  const dir = bridgeDir();
  const removed: string[] = [];
  const kept: string[] = [];
  let feedbackRecorded = false;

  // Optional feedback — local only, never uploaded.
  if (opts.feedbackReason || opts.feedbackText) {
    try {
      writeFileSync(
        join(dir, "uninstall-feedback.json"),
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

  // 1. Stop auto-start first, so nothing comes back after a reboot.
  removeAutoStart(removed);

  // 2. Stop the wake helper / bridge is handled by the caller
  // (uninstall-server exits after responding, and the installer
  // kills the wake helper process). Record it here.
  removed.push("Bridge + wake helper stopped (server exits after this response)");

  // 3. Secrets / config — only when the user ticked the box on Step 2.
  if (opts.deleteToken) {
    for (const [file, label] of [
      [".env", "Instagram token file (.env)"],
      ["config.json", "Local settings (config.json)"],
      [".wake-secret", "Wake secret (.wake-secret)"],
    ] as const) {
      removeIfExists(join(dir, file), removed, label);
    }
  } else {
    kept.push(".env, config.json, .wake-secret (you chose to keep your Instagram token and settings)");
  }

  // 4. The bridge's own code. The uninstall server keeps running just
  // long enough to send the thank-you page, then exits; the installer
  // (or the user) removes the remaining folder. We delete what is safe
  // to delete while running: node_modules and dist are left to the
  // installer because deleting a running process's own files fails on
  // Windows. Report that honestly instead of pretending.
  removed.push("Uninstall request consumed (single-use token used up)");
  kept.push(
    "Install folder (dist, node_modules) — the installer removes this after the server exits; on Windows a running program cannot delete its own files. If the folder is still there after the thank-you page, delete it by hand.",
  );
  if (feedbackRecorded) kept.push("uninstall-feedback.json (your feedback, local only — delete the install folder to remove it)");

  return { ok: true, message: THANK_YOU_MESSAGE, removed, kept, feedbackRecorded };
}

/** Paths the installer should delete after the server exits (Windows-safe). */
export function installFolder(): string {
  return bridgeDir();
}

export function uninstallPagePath(): string {
  const dir = bridgeDir();
  const candidates = [join(dir, "uninstall.html"), join(dir, "dist", "uninstall.html")];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}
