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
 * the AI can ask, only the human can approve. (The dashboard toggle
 * is the human clicking directly, so it confirms in the page.)
 *
 * What a switch does (instant, no reinstall):
 *   auto_start — writes `startup_mode: "auto_start"` to config.json
 *     (in the app-data settings folder, see src/config.ts) and
 *     creates USER-level auto-start entries:
 *       1. the tiny wake helper (`--wake`, 5–10 MB RAM), and
 *       2. IF web-AI access is enabled, the headless relay
 *          (`--relay`), so web AIs can reach this PC after a reboot
 *          without the user opening the dashboard first.
 *     The relay exits 0 immediately when web access is off, and no
 *     entry force-restarts on a clean exit (macOS KeepAlive uses
 *     SuccessfulExit=false; Windows Run / Linux autostart never
 *     respawn), so a stale relay entry can never respawn-loop.
 *     Enabling/disabling web access re-syncs the entries via
 *     `syncAutostartEntries()` when auto-start is on.
 *   on_demand  — writes `startup_mode: "on_demand"` and removes
 *     both entries. Nothing runs at login any more.
 *
 * Per-OS entries (all user-level, NO admin / sudo needed):
 *   Windows — HKCU Run values `InstagramMCPBridge` (wake) and
 *     `InstagramMCPBridgeRelay` (relay), quoted so a program path
 *     with spaces works. `reg.exe add/delete`, no admin.
 *   macOS   — LaunchAgent plists
 *     ~/Library/LaunchAgents/com.instagram-mcp-bridge.plist (wake)
 *     and com.instagram-mcp-bridge.relay.plist (relay), RunAtLoad +
 *     KeepAlive{SuccessfulExit:false} (restart only after a crash).
 *   Linux   — autostart .desktop files
 *     ~/.config/autostart/instagram-mcp-bridge.desktop (wake) and
 *     instagram-mcp-bridge-relay.desktop (relay), Exec args quoted
 *     per the Desktop Entry spec; systemd user units of the same
 *     names are removed so mechanisms never fight.
 *
 * If an OS entry cannot be created/removed (missing reg.exe, a
 * locked file, a permission error), the mode is NOT saved and the
 * tool returns a clear error — it never pretends the switch worked
 * and never crashes the bridge.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import {
  configDir, configJsonPath, ensureParentDir, installDir, isSingleExecutable,
} from "./config.js";

export type StartupMode = "auto_start" | "on_demand";
export const STARTUP_MODES: StartupMode[] = ["auto_start", "on_demand"];
export const DEFAULT_STARTUP_MODE: StartupMode = "on_demand";

export const WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const WIN_WAKE_VALUE = "InstagramMCPBridge";
export const WIN_RELAY_VALUE = "InstagramMCPBridgeRelay";
/** Desktop (Tauri) shell auto-start value — created by the shell, removed by clean uninstall. */
export const WIN_SHELL_VALUE = "InstagramMCPBridgeShell";
export const MAC_WAKE_LABEL = "com.instagram-mcp-bridge";
export const MAC_RELAY_LABEL = "com.instagram-mcp-bridge.relay";
/** Desktop (Tauri) shell LaunchAgent label — created by the shell, removed by clean uninstall. */
export const MAC_SHELL_LABEL = "com.instagram-mcp-bridge.shell";

/** Settings folder — see src/config.ts. */
export function bridgeDir(): string {
  return configDir();
}

function readConfigJson(path: string = configJsonPath()): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Current mode, read fresh from config.json every call. Default: on_demand. */
export function getStartupMode(path: string = configJsonPath()): StartupMode {
  const raw = readConfigJson(path).startup_mode;
  return raw === "auto_start" || raw === "on_demand" ? raw : DEFAULT_STARTUP_MODE;
}

/** Is web-AI access enabled in config.json (`relay.enabled`)? Fresh read. */
export function isWebAccessEnabled(path: string = configJsonPath()): boolean {
  const relay = readConfigJson(path).relay;
  return Boolean(relay && typeof relay === "object" && (relay as Record<string, unknown>).enabled === true);
}

/** Persist the mode, keeping every other key in config.json untouched. */
export function saveStartupMode(mode: StartupMode, path: string = configJsonPath()): void {
  const p = path;
  const cfg = readConfigJson(p);
  cfg.startup_mode = mode;
  ensureParentDir(p);
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

/** Windows Run-value command: every argument double-quoted (spaces safe). */
export function windowsCommand(argv: string[]): string {
  return argv.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" ");
}

/**
 * Desktop Entry Exec quoting: arguments containing spaces or reserved
 * characters are double-quoted, with " $ ` \ escaped inside the quotes.
 */
export function desktopExec(argv: string[]): string {
  return argv
    .map((a) => (/[\s"$`\\]/.test(a) ? `"${a.replace(/(["$`\\])/g, "\\$1")}"` : a))
    .join(" ");
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function launchAgentPlist(label: string, argv: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xmlEscape(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${argv.map((a) => `\t\t<string>${xmlEscape(a)}</string>`).join("\n")}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<dict>
\t\t<key>SuccessfulExit</key>
\t\t<false/>
\t</dict>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
</dict>
</plist>
`;
}

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  home?: string;
  /** Install folder (wake-helper.js / dist lookup). Legacy name: dir. */
  dir?: string;
  installDir?: string;
  nodePath?: string;
  execPath?: string;
  sea?: boolean;
  /** Include the --relay entry. Default: read relay.enabled from config. */
  webAccessEnabled?: boolean;
  /** config.json path seam (tests). Default: settings folder. */
  configPath?: string;
}

export interface AutostartAction {
  description: string;
  createFiles: { path: string; content: string }[];
  removeFiles: string[];
  runCommands: { file: string; args: string[]; description: string }[];
  /** Whether this plan includes the relay entry. */
  includesRelay: boolean;
}

/**
 * Pure plan builder — no OS calls, so the Windows / macOS plans can
 * be unit-checked on any machine. `platform` and `home` default to
 * the real ones; tests pass "win32"/"darwin" and a fake home.
 */
export function getAutostartPlan(mode: StartupMode, opts: AutostartOptions = {}): AutostartAction {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const dir = opts.installDir ?? opts.dir ?? installDir();
  const nodePath = opts.nodePath ?? process.execPath;
  const web = opts.webAccessEnabled ?? isWebAccessEnabled(opts.configPath);
  // Download users have only the single-file binary: wake and relay
  // are modes of that binary. Source installs use wake-helper.js when
  // present for wake, and the built bridge for both modes otherwise.
  const sea = opts.sea ?? isSingleExecutable(opts.execPath);
  const exe = opts.execPath ?? process.execPath;
  const wakeArgv: string[] = sea
    ? [exe, "--wake"]
    : existsSync(join(dir, "wake-helper.js"))
      ? [nodePath, join(dir, "wake-helper.js")]
      : [nodePath, join(dir, "dist", "index.js"), "--wake"];
  const relayArgv: string[] = sea ? [exe, "--relay"] : [nodePath, join(dir, "dist", "index.js"), "--relay"];
  const includesRelay = mode === "auto_start" && web;

  const regAdd = (value: string, argv: string[]) => ({
    file: "reg",
    args: ["add", WIN_RUN_KEY, "/v", value, "/t", "REG_SZ", "/d", windowsCommand(argv), "/f"],
    description: `reg add HKCU Run value ${value} (user hive, no admin)`,
  });
  const regDelete = (value: string) => ({
    file: "reg",
    args: ["delete", WIN_RUN_KEY, "/v", value, "/f"],
    description: `reg delete HKCU Run value ${value} (user hive, no admin)`,
  });
  const macWake = join(home, "Library", "LaunchAgents", `${MAC_WAKE_LABEL}.plist`);
  const macRelay = join(home, "Library", "LaunchAgents", `${MAC_RELAY_LABEL}.plist`);
  const linWake = join(home, ".config", "autostart", "instagram-mcp-bridge.desktop");
  const linRelay = join(home, ".config", "autostart", "instagram-mcp-bridge-relay.desktop");
  const linUnits = [
    join(home, ".config", "systemd", "user", "instagram-mcp-bridge.service"),
    join(home, ".config", "systemd", "user", "instagram-mcp-bridge-relay.service"),
  ];

  if (mode === "on_demand") {
    if (platform === "win32") {
      return {
        description: "Remove the Windows auto-start entries (HKCU Run values) for the wake helper and the web relay.",
        createFiles: [], removeFiles: [],
        runCommands: [regDelete(WIN_WAKE_VALUE), regDelete(WIN_RELAY_VALUE)],
        includesRelay: false,
      };
    }
    if (platform === "darwin") {
      return {
        description: "Remove the macOS LaunchAgent plists for the wake helper and the web relay.",
        createFiles: [], removeFiles: [macWake, macRelay], runCommands: [], includesRelay: false,
      };
    }
    return {
      description: "Remove the Linux autostart entries (and any systemd user units) for the wake helper and the web relay.",
      createFiles: [], removeFiles: [linWake, linRelay, ...linUnits], runCommands: [], includesRelay: false,
    };
  }

  // auto_start
  if (platform === "win32") {
    return {
      description: includesRelay
        ? "Create Windows auto-start entries (HKCU Run values, user hive, no admin) for the wake helper and the web relay."
        : "Create a Windows auto-start entry (HKCU Run value, user hive, no admin) for the wake helper, and remove any stale web-relay entry.",
      createFiles: [], removeFiles: [],
      runCommands: includesRelay
        ? [regAdd(WIN_WAKE_VALUE, wakeArgv), regAdd(WIN_RELAY_VALUE, relayArgv)]
        : [regAdd(WIN_WAKE_VALUE, wakeArgv), regDelete(WIN_RELAY_VALUE)],
      includesRelay,
    };
  }
  if (platform === "darwin") {
    return {
      description: includesRelay
        ? "Create macOS LaunchAgent plists so the wake helper and the web relay start at login."
        : "Create a macOS LaunchAgent plist so the wake helper starts at login, and remove any stale web-relay plist.",
      createFiles: [
        { path: macWake, content: launchAgentPlist(MAC_WAKE_LABEL, wakeArgv) },
        ...(includesRelay ? [{ path: macRelay, content: launchAgentPlist(MAC_RELAY_LABEL, relayArgv) }] : []),
      ],
      removeFiles: includesRelay ? [] : [macRelay],
      runCommands: [],
      includesRelay,
    };
  }
  const desktop = (name: string, comment: string, argv: string[]) =>
    `[Desktop Entry]\nType=Application\nName=${name}\nComment=${comment}\nExec=${desktopExec(argv)}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
  return {
    description: includesRelay
      ? "Create Linux autostart .desktop files so the wake helper and the web relay start at login."
      : "Create a Linux autostart .desktop file so the wake helper starts at login, and remove any stale web-relay entry.",
    createFiles: [
      {
        path: linWake,
        content: desktop(
          "Instagram MCP Bridge (wake helper)",
          "Starts the tiny wake listener so your AI can wake the Instagram bridge when you need to post. Uses about 5-10 MB RAM.",
          wakeArgv,
        ),
      },
      ...(includesRelay
        ? [{
            path: linRelay,
            content: desktop(
              "Instagram MCP Bridge (web relay)",
              "Keeps web-AI access connected so Claude.ai / ChatGPT / Gemini can reach the bridge on this PC.",
              relayArgv,
            ),
          }]
        : []),
    ],
    removeFiles: includesRelay ? linUnits : [linRelay, ...linUnits],
    runCommands: [],
    includesRelay,
  };
}

export interface AutostartStatus {
  mode: StartupMode;
  webAccessEnabled: boolean;
  /** Entry present? null = cannot tell on this platform/machine. */
  wakeEntry: boolean | null;
  relayEntry: boolean | null;
  /** Plain-English summary for the dashboard / status screen. */
  summary: string;
}

/** What auto-start actually looks like right now (config + OS entries). */
export function getAutostartStatus(opts: AutostartOptions = {}): AutostartStatus {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const mode = getStartupMode(opts.configPath);
  const web = opts.webAccessEnabled ?? isWebAccessEnabled(opts.configPath);
  let wakeEntry: boolean | null = null;
  let relayEntry: boolean | null = null;
  if (platform === "darwin") {
    wakeEntry = existsSync(join(home, "Library", "LaunchAgents", `${MAC_WAKE_LABEL}.plist`));
    relayEntry = existsSync(join(home, "Library", "LaunchAgents", `${MAC_RELAY_LABEL}.plist`));
  } else if (platform === "linux") {
    wakeEntry = existsSync(join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"));
    relayEntry = existsSync(join(home, ".config", "autostart", "instagram-mcp-bridge-relay.desktop"));
  } else if (platform === "win32") {
    const query = (value: string): boolean | null => {
      try {
        execFileSync("reg", ["query", WIN_RUN_KEY, "/v", value], { timeout: 10_000, windowsHide: true });
        return true;
      } catch (e) {
        // reg query exits 1 when the value is absent; ENOENT (no reg.exe,
        // e.g. unit tests on Linux) means "cannot tell".
        return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? null : false;
      }
    };
    wakeEntry = query(WIN_WAKE_VALUE);
    relayEntry = query(WIN_RELAY_VALUE);
  }
  const summary =
    mode !== "auto_start"
      ? "Off — nothing runs at login."
      : web
        ? "On — the wake helper and the web relay start at login, so local and web AIs can post whenever this PC is on."
        : "On — the wake helper starts at login. Turn on Web AI access and the web relay will start at login too.";
  return { mode, webAccessEnabled: web, wakeEntry, relayEntry, summary };
}

function runCommand(file: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000, windowsHide: true }, (err) => {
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
  includesRelay: boolean;
  created: string[];
  removed: string[];
  commandsRun: string[];
  error?: string;
  note?: string;
}

/**
 * Apply a mode: create/remove the OS auto-start entries, then persist
 * the mode to config.json. If the OS step fails, the mode is NOT
 * saved and ok:false is returned — the bridge never pretends a
 * switch worked. Never throws for an OS failure. Safe to re-apply
 * the current mode (that is how entries are re-synced after web
 * access is enabled/disabled, or after the program file moves).
 */
export async function applyStartupMode(
  mode: StartupMode,
  opts: AutostartOptions = {},
): Promise<ApplyResult> {
  const platform = opts.platform ?? process.platform;
  const plan = getAutostartPlan(mode, opts);
  const created: string[] = [];
  const removed: string[] = [];
  const commandsRun: string[] = [];
  const fail = (error: string): ApplyResult => ({
    ok: false, applied: false, mode: getStartupMode(opts.configPath), platform,
    plan: plan.description, includesRelay: plan.includesRelay,
    created, removed, commandsRun, error,
  });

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
        return fail(
          `Could not ${mode === "auto_start" ? "enable" : "disable"} auto-start on ${platform}: ${r.error}. ` +
          `The startup mode was NOT changed (still ${getStartupMode(opts.configPath)}). ` +
          `You can do it by hand: ${c.description}. No reinstall is needed — just fix the entry and try again.`,
        );
      }
    }
  } catch (e) {
    return fail(
      `Could not ${mode === "auto_start" ? "enable" : "disable"} auto-start on ${platform}: ` +
      `${e instanceof Error ? e.message : String(e)}. The startup mode was NOT changed (still ${getStartupMode(opts.configPath)}).`,
    );
  }

  saveStartupMode(mode, opts.configPath);
  const note =
    platform === "darwin" && mode === "auto_start"
      ? `Takes effect at next login (or run: launchctl load ~/Library/LaunchAgents/${MAC_WAKE_LABEL}.plist` +
        `${plan.includesRelay ? ` and launchctl load ~/Library/LaunchAgents/${MAC_RELAY_LABEL}.plist` : ""}).`
      : platform === "darwin"
        ? "Takes effect at next login; the wake helper and web relay stop being started at login from now on."
        : mode === "auto_start"
          ? plan.includesRelay
            ? "From the next login, the wake helper and the web relay start automatically."
            : "From the next login, the wake helper starts automatically."
          : "Nothing will start at login from now on.";
  return {
    ok: true, applied: true, mode, platform, plan: plan.description,
    includesRelay: plan.includesRelay, created, removed, commandsRun, note,
  };
}

/**
 * Re-sync OS entries with the saved mode + current web-access flag.
 * Called after web access is enabled/disabled so the relay entry
 * appears/disappears without the user touching the auto-start toggle.
 * No-op (ok) when on-demand. Best-effort: returns the ApplyResult.
 */
export async function syncAutostartEntries(opts: AutostartOptions = {}): Promise<ApplyResult | null> {
  if (getStartupMode(opts.configPath) !== "auto_start") return null;
  return applyStartupMode("auto_start", opts);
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
 * - confirm=true: applies the switch (OS entries + config.json).
 *   Re-applying the current mode re-syncs the entries (e.g. after
 *   the program file moved to a new folder) instead of no-oping.
 */
export async function requestStartupModeChange(
  mode: StartupMode,
  confirm: boolean,
): Promise<StartupChangeRequest> {
  const current = getStartupMode();
  const web = isWebAccessEnabled();
  if (!confirm) {
    return {
      ok: true,
      switched: false,
      needs_confirmation: true,
      current_mode: current,
      requested_mode: mode,
      instruction_for_ai:
        `Ask the user first, exactly: "Do you want to switch the Instagram MCP Bridge to ${mode === "auto_start" ? "auto-start" : "on-demand"}? ` +
        `${mode === "auto_start"
          ? `A tiny wake helper (5–10 MB RAM) will start when your PC turns on, so your AI can wake the bridge when you need to post.${web ? " Because Web AI access is on, the web relay will also start at login, so web AIs stay connected after a reboot." : ""} It still turns itself off after 5 minutes idle.`
          : "Nothing will run when your PC turns on — no wake helper and no web relay. You start the bridge yourself (double-click / On button) when you want to post, and web AIs cannot reach this PC until you do."} ` +
        `Current mode is ${current}." Only if the user says Yes, call set_startup_mode again with the same mode and confirm=true. ` +
        `If the user says No, do nothing and tell them the mode stays ${current}. Never call with confirm=true without that Yes.`,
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
    switched: mode !== current,
    needs_confirmation: false,
    current_mode: current,
    requested_mode: mode,
    already_in_mode: mode === current,
    autostart: applied,
  };
}
