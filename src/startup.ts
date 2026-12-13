/**
 * startup.ts — the `set_startup_mode` tool's logic: switch the bridge
 * between auto-start and on-demand, any time, with no reinstall.
 *
 * SAFETY RULE (the whole point of this file):
 * Nothing here switches silently. The MCP tool must call
 * `requestStartupModeChange()` with `confirm: false` first, which
 * returns an ask-for-confirmation payload and changes NOTHING. Only
 * when the user has said Yes (the AI re-calls with `confirm: true`)
 * does `applyStartupMode()` run. That mirrors the uninstall flow:
 * the AI can ask, only the human can approve.
 *
 * What a switch does (instant, no reinstall):
 *   auto_start — writes `startup_mode: "auto_start"` to config.json
 *     and creates a USER-level auto-start entry for the tiny wake
 *     helper (5–10 MB RAM). The full bridge still only runs when
 *     woken, and still shuts itself off after 5 min idle.
 *   on_demand  — writes `startup_mode: "on_demand"` and removes
 *     that entry. Nothing runs at login any more.
 *
 * Per-OS entries (all user-level, NO admin / sudo needed):
 *   Windows — HKCU Run value `InstagramMCPBridge` (current-user
 *     hive only; `reg.exe add/delete`, no admin) pointing at the
 *     wake helper. Matches what INSTALL.md's installer writes and
 *     what uninstall.ts removes.
 *   macOS   — LaunchAgent plist
 *     ~/Library/LaunchAgents/com.instagram-mcp-bridge.plist
 *     (RunAtLoad, runs the wake helper at login).
 *   Linux   — autostart .desktop file
 *     ~/.config/autostart/instagram-mcp-bridge.desktop
 *     (plus removal of a systemd user unit if one exists, so the
 *     two mechanisms never fight).
 *
 * If the OS entry cannot be created/removed (missing reg.exe, a
 * locked file, a permission error), the mode is NOT saved and the
 * tool returns a clear error — it never pretends the switch worked
 * and never crashes the bridge. The caller can retry, or change the
 * entry by hand (the exact path/command is in the error details).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { bridgeDir as configBridgeDir, isSingleExecutable } from "./config.js";

export type StartupMode = "auto_start" | "on_demand";
export const STARTUP_MODES: StartupMode[] = ["auto_start", "on_demand"];
export const DEFAULT_STARTUP_MODE: StartupMode = "on_demand";

/** Folder the bridge is installed in — see src/config.ts (SEA-aware). */
export function bridgeDir(): string {
  return configBridgeDir();
}

function configPath(): string {
  return join(bridgeDir(), "config.json");
}

function readConfigJson(): Record<string, unknown> {
  const p = configPath();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Current mode, read fresh from config.json every call. Default: on_demand. */
export function getStartupMode(): StartupMode {
  const raw = readConfigJson().startup_mode;
  return raw === "auto_start" || raw === "on_demand" ? raw : DEFAULT_STARTUP_MODE;
}

/** Persist the mode, keeping every other key in config.json untouched. */
export function saveStartupMode(mode: StartupMode): void {
  const cfg = readConfigJson();
  cfg.startup_mode = mode;
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

function quote(p: string): string {
  return p.includes(" ") ? `"${p}"` : p;
}

export interface AutostartAction {
  /** Human-readable description of what will happen. */
  description: string;
  /** Files to create (path + contents). Empty when removing. */
  createFiles: { path: string; content: string }[];
  /** Paths to delete. */
  removeFiles: string[];
  /** Commands to run, each as argv (never through a shell). */
  runCommands: { file: string; args: string[]; description: string }[];
}

/**
 * Pure plan builder — no filesystem or OS calls, so the Windows /
 * macOS plans can be unit-checked on any machine. `platform` and
 * `home` default to the real ones; tests pass "win32"/"darwin".
 */
export function getAutostartPlan(
  mode: StartupMode,
  opts: { platform?: NodeJS.Platform; home?: string; dir?: string; nodePath?: string; execPath?: string; sea?: boolean } = {},
): AutostartAction {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const dir = opts.dir ?? bridgeDir();
  const nodePath = opts.nodePath ?? process.execPath;
  // Download users have only the single-file binary: the wake helper
  // is a mode of that binary (`<binary> --wake`). Source installs use
  // wake-helper.js when present, else the built bridge's --wake mode.
  const sea = opts.sea ?? isSingleExecutable();
  const wakeArgv: string[] = sea
    ? [opts.execPath ?? process.execPath, "--wake"]
    : existsSync(join(dir, "wake-helper.js"))
      ? [nodePath, join(dir, "wake-helper.js")]
      : [nodePath, join(dir, "dist", "index.js"), "--wake"];
  const wakeCommand = wakeArgv.map((a) => `"${a}"`).join(" ");

  if (mode === "on_demand") {
    if (platform === "win32") {
      return {
        description: "Remove the Windows auto-start entry (HKCU Run value) for the wake helper.",
        createFiles: [],
        removeFiles: [],
        runCommands: [
          {
            file: "reg",
            args: ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "InstagramMCPBridge", "/f"],
            description: "reg delete HKCU Run value InstagramMCPBridge (user hive, no admin)",
          },
        ],
      };
    }
    if (platform === "darwin") {
      return {
        description: "Remove the macOS LaunchAgent plist for the wake helper.",
        createFiles: [],
        removeFiles: [join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.plist")],
        runCommands: [],
      };
    }
    return {
      description: "Remove the Linux autostart entry (and any systemd user unit) for the wake helper.",
      createFiles: [],
      removeFiles: [
        join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"),
        join(home, ".config", "systemd", "user", "instagram-mcp-bridge.service"),
      ],
      runCommands: [],
    };
  }

  // auto_start
  if (platform === "win32") {
    return {
      description: "Create a Windows auto-start entry (HKCU Run value, user hive, no admin) for the wake helper.",
      createFiles: [],
      removeFiles: [],
      runCommands: [
        {
          file: "reg",
          args: [
            "add",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "InstagramMCPBridge",
            "/t",
            "REG_SZ",
            "/d",
            wakeCommand,
            "/f",
          ],
          description: "reg add HKCU Run value InstagramMCPBridge (user hive, no admin)",
        },
      ],
    };
  }
  if (platform === "darwin") {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>Label</key>\n\t<string>com.instagram-mcp-bridge</string>\n\t<key>ProgramArguments</key>\n\t<array>\n${wakeArgv.map((a) => `\t\t<string>${a.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`).join("\n")}\n\t</array>\n\t<key>RunAtLoad</key>\n\t<true/>\n</dict>\n</plist>\n`;
    return {
      description: "Create a macOS LaunchAgent plist so the wake helper starts at login.",
      createFiles: [{ path: join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.plist"), content: plist }],
      removeFiles: [],
      runCommands: [],
    };
  }
  const desktop = `[Desktop Entry]\nType=Application\nName=Instagram MCP Bridge (wake helper)\nComment=Starts the tiny wake listener so your AI can wake the Instagram bridge when you need to post. Uses about 5-10 MB RAM.\nExec=${wakeArgv.map(quote).join(" ")}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
  return {
    description: "Create a Linux autostart .desktop file so the wake helper starts at login.",
    createFiles: [{ path: join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"), content: desktop }],
    removeFiles: [],
    runCommands: [],
  };
}

function runCommand(file: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000 }, (err) => {
      if (!err) return resolve({ ok: true });
      // reg delete returns exit code 1 when the value does not exist —
      // that means "already off", not a failure.
      if (file === "reg" && args[0] === "delete") return resolve({ ok: true, error: "entry did not exist (already off)" });
      resolve({ ok: false, error: err.message });
    });
  });
}

export interface ApplyResult {
  ok: boolean;
  applied: boolean;
  mode: StartupMode;
  platform: NodeJS.Platform;
  plan: string;
  created: string[];
  removed: string[];
  commandsRun: string[];
  error?: string;
  note?: string;
}

/**
 * Apply a mode: create/remove the OS auto-start entry, then persist
 * the mode to config.json. If the OS step fails, the mode is NOT
 * saved and ok:false is returned — the bridge never pretends a
 * switch worked. Never throws for an OS failure.
 */
export async function applyStartupMode(
  mode: StartupMode,
  opts: { platform?: NodeJS.Platform; home?: string; dir?: string; nodePath?: string; execPath?: string; sea?: boolean } = {},
): Promise<ApplyResult> {
  const platform = opts.platform ?? process.platform;
  const plan = getAutostartPlan(mode, opts);
  const created: string[] = [];
  const removed: string[] = [];
  const commandsRun: string[] = [];

  try {
    for (const f of plan.createFiles) {
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.content, { mode: 0o600 });
      created.push(f.path);
    }
    for (const p of plan.removeFiles) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(p);
      }
    }
    for (const c of plan.runCommands) {
      const r = await runCommand(c.file, c.args);
      commandsRun.push(c.description);
      if (!r.ok) {
        return {
          ok: false,
          applied: false,
          mode: getStartupMode(),
          platform,
          plan: plan.description,
          created,
          removed,
          commandsRun,
          error:
            `Could not ${mode === "auto_start" ? "enable" : "disable"} auto-start on ${platform}: ${r.error}. ` +
            `The startup mode was NOT changed (still ${getStartupMode()}). ` +
            `You can do it by hand: ${c.description}. No reinstall is needed — just fix the entry and try again.`,
        };
      }
    }
  } catch (e) {
    return {
      ok: false,
      applied: false,
      mode: getStartupMode(),
      platform,
      plan: plan.description,
      created,
      removed,
      commandsRun,
      error: `Could not ${mode === "auto_start" ? "enable" : "disable"} auto-start on ${platform}: ${e instanceof Error ? e.message : String(e)}. The startup mode was NOT changed (still ${getStartupMode()}).`,
    };
  }

  saveStartupMode(mode);
  const note =
    platform === "darwin" && mode === "auto_start"
      ? "Takes effect at next login (or run: launchctl load ~/Library/LaunchAgents/com.instagram-mcp-bridge.plist)."
      : platform === "darwin"
        ? "Takes effect at next login; the wake helper stops being started at login from now on."
        : undefined;
  return { ok: true, applied: true, mode, platform, plan: plan.description, created, removed, commandsRun, note };
}

export interface StartupChangeRequest {
  ok: boolean;
  switched: boolean;
  needs_confirmation: boolean;
  current_mode: StartupMode;
  requested_mode: StartupMode;
  already_in_mode?: boolean;
  autostart?: ApplyResult;
  error?: string;
  instruction_for_ai?: string;
}

/**
 * The two-step gate the MCP tool uses.
 * - confirm=false (or omitted): changes NOTHING, returns a prompt
 *   the AI must show the user for a Yes/No answer.
 * - confirm=true: applies the switch (OS entry + config.json).
 * - requested == current + confirm=true: no-op success, nothing written.
 */
export async function requestStartupModeChange(
  mode: StartupMode,
  confirm: boolean,
): Promise<StartupChangeRequest> {
  const current = getStartupMode();
  if (!confirm) {
    return {
      ok: true,
      switched: false,
      needs_confirmation: true,
      current_mode: current,
      requested_mode: mode,
      instruction_for_ai:
        `Ask the user first, exactly: "Do you want to switch the Instagram MCP Bridge to ${mode === "auto_start" ? "auto-start" : "on-demand"}? ` +
        `${mode === "auto_start" ? "A tiny wake helper (5–10 MB RAM) will start when your PC turns on, so your AI can wake the bridge when you need to post. It still turns itself off after 5 minutes idle." : "Nothing will run when your PC turns on. You start the bridge yourself (double-click / On button) when you want to post."} ` +
        `Current mode is ${current}." Only if the user says Yes, call set_startup_mode again with the same mode and confirm=true. ` +
        `If the user says No, do nothing and tell them the mode stays ${current}. Never call with confirm=true without that Yes.`,
    };
  }
  if (mode === current) {
    return {
      ok: true,
      switched: false,
      needs_confirmation: false,
      current_mode: current,
      requested_mode: mode,
      already_in_mode: true,
    };
  }
  const applied = await applyStartupMode(mode);
  if (!applied.ok) {
    return {
      ok: false,
      switched: false,
      needs_confirmation: false,
      current_mode: current,
      requested_mode: mode,
      error: applied.error,
      autostart: applied,
    };
  }
  return {
    ok: true,
    switched: true,
    needs_confirmation: false,
    current_mode: current,
    requested_mode: mode,
    autostart: applied,
  };
}
