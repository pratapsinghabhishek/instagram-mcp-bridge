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
 * What uninstalling does (after the final click) — the CLEAN
 * uninstall, shared by the GUI flow and the sidecar CLI
 * `--uninstall-cleanup [--keep-settings]` (the desktop shell runs
 * the CLI when the app itself is removed):
 *  1. Disables web-AI access server-side, best effort
 *     (relay.disable()), so connected web AIs are revoked even
 *     though this PC is about to stop polling.
 *  2. Removes the bridge entry from every detected local AI client
 *     config (Claude Code, Codex, VS Code, Cursor, Claude Desktop,
 *     Gemini CLI, Windsurf) — only our entry, with the usual backup.
 *  3. Removes ALL auto-start entries (wake helper + web relay +
 *     desktop shell): Windows HKCU Run values + Start Menu shortcut;
 *     macOS LaunchAgent plists; Linux autostart .desktop files and
 *     any systemd user units. Missing = skipped.
 *  4. Deletes the whole settings folder (token, config, wake
 *     secret, uploads) AND the OS credential-store entries
 *     (Keychain / Secret Service items; DPAPI ciphertext lives in
 *     config.json, so the folder deletion removes it) — UNLESS the
 *     user ticked "Keep my settings" (GUI checkbox, UNCHECKED by
 *     default) or passed --keep-settings. Default is delete all.
 *     The folder path is validated before anything is removed
 *     (validateSettingsDirForDeletion): only the app-data settings
 *     folder (or an explicit BRIDGE_CONFIG_DIR/BRIDGE_HOME override
 *     that looks like a settings folder) can ever be deleted —
 *     never home, never the install folder, never a symlink target.
 *  5. Shows the final page: "Thank you for using us".
 *
 * Feedback is optional, local-only, and never uploaded. It is kept
 * in the settings folder only when settings are kept; with a clean
 * delete it is discarded along with everything else.
 */
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import {
  appDataConfigDir, configDir as configSettingsDir, ensureParentDir,
  installDir as configInstallDir, isSingleExecutable,
} from "./config.js";
import {
  MAC_RELAY_LABEL, MAC_SHELL_LABEL, MAC_WAKE_LABEL,
  WIN_RELAY_VALUE, WIN_RUN_KEY, WIN_SHELL_VALUE, WIN_WAKE_VALUE,
} from "./startup.js";
import { listAiClients, removeAiClient, type AiClientsOptions } from "./ai-clients.js";
import { deleteStoredToken, storedTokenFromEntry, type StoredToken } from "./token-store.js";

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
  runCommand?: (file: string, args: string[]) => void | Promise<void>;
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

interface AutostartRemovalPlan {
  files: { path: string; label: string }[];
  commands: { file: string; args: string[]; label: string }[];
  /** Windows only: one summary line instead of per-value lines. */
  summary?: string;
}

/** Every auto-start entry clean uninstall removes: wake + relay + desktop shell. */
function autostartRemovalPlan(opts: Pick<UninstallOptions, "platform" | "home" | "appDataDir">): AutostartRemovalPlan {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir();
  if (platform === "win32") {
    const appData = opts.appDataDir ?? process.env.APPDATA ?? join(home, "AppData", "Roaming");
    return {
      commands: [WIN_WAKE_VALUE, WIN_RELAY_VALUE, WIN_SHELL_VALUE].map((value) => ({
        file: "reg",
        args: ["delete", WIN_RUN_KEY, "/v", value, "/f"],
        label: `Windows auto-start entry ${value}`,
      })),
      files: [{
        path: join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Instagram MCP Bridge.lnk"),
        label: "Start Menu shortcut",
      }],
      summary: "Windows auto-start entries for the wake helper, web relay and desktop shell (removal requested)",
    };
  }
  if (platform === "darwin") {
    const dir = join(home, "Library", "LaunchAgents");
    return {
      commands: [],
      files: [
        { path: join(dir, `${MAC_WAKE_LABEL}.plist`), label: "macOS LaunchAgent (wake helper auto-start)" },
        { path: join(dir, `${MAC_RELAY_LABEL}.plist`), label: "macOS LaunchAgent (web relay auto-start)" },
        { path: join(dir, `${MAC_SHELL_LABEL}.plist`), label: "macOS LaunchAgent (desktop shell auto-start)" },
      ],
    };
  }
  const autostart = join(home, ".config", "autostart");
  const units = join(home, ".config", "systemd", "user");
  return {
    commands: [],
    files: [
      { path: join(autostart, "instagram-mcp-bridge.desktop"), label: "Linux autostart entry (wake helper)" },
      { path: join(autostart, "instagram-mcp-bridge-relay.desktop"), label: "Linux autostart entry (web relay)" },
      { path: join(autostart, "instagram-mcp-bridge-shell.desktop"), label: "Linux autostart entry (desktop shell)" },
      { path: join(units, "instagram-mcp-bridge.service"), label: "Linux systemd user unit (wake helper)" },
      { path: join(units, "instagram-mcp-bridge-relay.service"), label: "Linux systemd user unit (web relay)" },
      { path: join(units, "instagram-mcp-bridge-shell.service"), label: "Linux systemd user unit (desktop shell)" },
    ],
  };
}

function removeAutoStart(removed: string[], opts: UninstallOptions): void {
  const plan = autostartRemovalPlan(opts);
  const run = opts.runCommand ?? ((file: string, args: string[]) => {
    execFile(file, args, { windowsHide: true }, () => { /* best effort */ });
  });
  for (const c of plan.commands) void run(c.file, c.args);
  if (plan.summary) removed.push(plan.summary);
  for (const f of plan.files) removeIfExists(f.path, removed, f.label);
}

async function removeAutoStartAsync(
  removed: string[], errors: string[],
  opts: Pick<UninstallOptions, "platform" | "home" | "appDataDir" | "runCommand">,
): Promise<void> {
  const plan = autostartRemovalPlan(opts);
  const run = opts.runCommand ?? ((file: string, args: string[]) =>
    new Promise<void>((resolveRun) => {
      execFile(file, args, { windowsHide: true, timeout: 15_000 }, () => resolveRun());
    }));
  for (const c of plan.commands) {
    try {
      await run(c.file, c.args);
      removed.push(c.label);
    } catch (e) {
      errors.push(`Could not remove ${c.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const f of plan.files) {
    if (!existsSync(f.path)) continue;
    try {
      rmSync(f.path, { recursive: true, force: true });
      removed.push(f.label);
    } catch {
      errors.push(`Could not remove ${f.label} (${f.path}) — delete it by hand.`);
    }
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


/* ---------------- clean uninstall (GUI + --uninstall-cleanup) ---------------- */

export interface CleanUninstallOptions extends Omit<UninstallOptions, "deleteToken"> {
  /** Keep the settings folder + credential-store entries. Default false = delete all. */
  keepSettings?: boolean;
  /** AI-client detection/removal seams (tests use a temp home). */
  aiClientsOpts?: Omit<AiClientsOptions, "bridgeCommand"> & { bridgeCommand?: AiClientsOptions["bridgeCommand"] };
  /** Best-effort server-side relay disable (CLI/GUI inject; result also accepted via relayDisable). */
  relayDisableFn?: () => Promise<"disabled" | "failed" | "not_enabled">;
  /** Credential-store entry deleter (tests). Default: deleteStoredToken. */
  deleteTokenEntry?: (stored: StoredToken) => boolean | Promise<boolean>;
  /** Also delete legacy .env/config.json/.wake-secret beside the program. Default: packaged (SEA) only. */
  includeLegacyCopies?: boolean;
  /** Env for path validation (tests). Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface CleanUninstallResult extends UninstallResult {
  keepSettings: boolean;
  settingsDeleted: boolean;
  aiClientsRemoved: string[];
  tokenStoreEntriesRemoved: string[];
  errors: string[];
}

/** Folder names that are unambiguously this app's settings folder. */
const SETTINGS_DIR_NAMES = new Set(["InstagramPostingBridge", "instagram-posting-bridge"]);

export interface SettingsDirValidation {
  ok: boolean;
  resolved: string;
  reason?: string;
}

/**
 * May this folder be recursively deleted as "the settings folder"?
 * Only if it is recognisably OURS:
 *  - the per-OS app-data settings folder, or
 *  - a folder with our settings-folder name, or
 *  - exactly the explicit BRIDGE_CONFIG_DIR/BRIDGE_HOME override AND
 *    it looks like a settings folder (config.json/.env/.wake-secret).
 * Never: a relative path, a symlink, the filesystem root, the home
 * folder or an ancestor of it, the install folder or inside/above
 * it. This is the guard that keeps a bad env var or a dev-mode run
 * (settings = repo folder) from deleting anything outside app-data.
 */
export function validateSettingsDirForDeletion(
  dir: string,
  opts: { platform?: NodeJS.Platform; home?: string; installDir?: string; env?: NodeJS.ProcessEnv } = {},
): SettingsDirValidation {
  const env = opts.env ?? process.env;
  const home = resolve(opts.home ?? env.HOME ?? env.USERPROFILE ?? homedir());
  const install = resolve(opts.installDir ?? configInstallDir());
  if (!dir || !isAbsolute(dir)) {
    return { ok: false, resolved: dir ?? "", reason: `Settings path "${dir}" is not an absolute path — refusing to delete it.` };
  }
  const resolved = resolve(dir);
  const refuse = (reason: string): SettingsDirValidation => ({ ok: false, resolved, reason });
  if (resolved === dirname(resolved)) return refuse("Settings path is the filesystem root — refusing to delete it.");
  if (resolved === home || home.startsWith(resolved + sep)) {
    return refuse(`Settings path ${resolved} is your home folder (or contains it) — refusing to delete it.`);
  }
  if (resolved === install || resolved.startsWith(install + sep) || install.startsWith(resolved + sep)) {
    return refuse(
      `Settings path ${resolved} is the program/install folder (or inside/above it) — refusing to delete it. ` +
      `This usually means a developer/source run; delete the settings folder by hand if you meant to.`,
    );
  }
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) return refuse(`Settings path ${resolved} is a symbolic link — refusing to delete through it.`);
    if (!st.isDirectory()) return refuse(`Settings path ${resolved} is not a folder — refusing to delete it.`);
  } catch {
    // Does not exist: deletion is a no-op, but the name/override
    // checks below still apply so the contract stays strict.
  }
  const appData = resolve(appDataConfigDir({ platform: opts.platform, env, home }));
  if (resolved === appData) return { ok: true, resolved };
  if (SETTINGS_DIR_NAMES.has(basename(resolved))) return { ok: true, resolved };
  const override = env.BRIDGE_CONFIG_DIR || env.BRIDGE_HOME;
  if (override && resolve(override) === resolved) {
    const looksLikeSettings = ["config.json", ".env", ".wake-secret"].some((f) => existsSync(join(resolved, f)));
    if (looksLikeSettings || !existsSync(resolved)) return { ok: true, resolved };
    return refuse(
      `Settings path ${resolved} came from BRIDGE_CONFIG_DIR/BRIDGE_HOME but does not look like a bridge settings folder ` +
      `(no config.json/.env/.wake-secret) — refusing to delete it.`,
    );
  }
  return refuse(
    `Settings path ${resolved} is not the app-data settings folder (${appData}) — refusing to delete outside app-data. ` +
    `Delete it by hand if you are sure.`,
  );
}

interface TokenStoreRef { label: string; stored: StoredToken }

/** Credential-store refs named in config.json (accounts + relay). Labels only — never secret values. */
function collectTokenStoreRefs(settings: string, errors: string[]): TokenStoreRef[] {
  const refs: TokenStoreRef[] = [];
  const cfgPath = join(settings, "config.json");
  if (!existsSync(cfgPath)) return refs;
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
  } catch {
    errors.push(
      "config.json could not be read, so any OS credential-store entries it named could not be identified for deletion. " +
      "Check your Keychain / Secret Service for entries named \"instagram-mcp-bridge\" and delete them by hand.",
    );
    return refs;
  }
  const accounts = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  for (const a of accounts) {
    if (!a || typeof a !== "object") continue;
    const entry = a as Record<string, unknown>;
    const stored = storedTokenFromEntry(entry);
    if (stored) {
      const id = typeof entry.id === "string" && entry.id ? entry.id : "account";
      refs.push({ label: `Instagram token for ${id} (${stored.kind})`, stored });
    }
  }
  const relay = cfg.relay;
  if (relay && typeof relay === "object") {
    const r = relay as Record<string, unknown>;
    const stored: StoredToken | null =
      typeof r.relay_secret_dpapi === "string" && r.relay_secret_dpapi
        ? { kind: "dpapi", storedValue: r.relay_secret_dpapi }
        : typeof r.relay_secret_ref === "string" && r.relay_secret_ref.startsWith("keychain:")
          ? { kind: "keychain", storedValue: r.relay_secret_ref }
          : typeof r.relay_secret_ref === "string" && r.relay_secret_ref.startsWith("secret-service:")
            ? { kind: "secret-service", storedValue: r.relay_secret_ref }
            : null;
    if (stored) refs.push({ label: `Web-relay secret (${stored.kind})`, stored });
  }
  return refs;
}

/**
 * The clean uninstall. Call ONLY from a human-confirmed path: the
 * GUI uninstall page's final button, or the sidecar CLI the desktop
 * shell runs when the app is removed. Never from an MCP tool.
 * Default deletes everything; keepSettings preserves the settings
 * folder and credential-store entries (AI entries + auto-start +
 * server-side relay revocation still happen either way).
 */
export async function performCleanUninstall(opts: CleanUninstallOptions = {}): Promise<CleanUninstallResult> {
  const settings = opts.settingsDir ?? bridgeDir();
  const install = opts.installDir ?? configInstallDir();
  const keepSettings = opts.keepSettings === true;
  const removed: string[] = [];
  const kept: string[] = [];
  const errors: string[] = [];
  const aiClientsRemoved: string[] = [];
  const tokenStoreEntriesRemoved: string[] = [];
  let feedbackRecorded = false;
  let settingsDeleted = false;

  const result = (ok: boolean): CleanUninstallResult => ({
    ok, message: THANK_YOU_MESSAGE, removed, kept, feedbackRecorded,
    keepSettings, settingsDeleted, aiClientsRemoved, tokenStoreEntriesRemoved, errors,
  });

  // Validate BEFORE removing anything: a bad settings path aborts
  // the whole cleanup rather than half-doing it.
  if (!keepSettings) {
    const v = validateSettingsDirForDeletion(settings, {
      platform: opts.platform, home: opts.home, installDir: install, env: opts.env,
    });
    if (!v.ok) {
      errors.push(v.reason ?? `Refusing to delete settings folder ${settings}.`);
      kept.push(`Everything — clean uninstall was aborted before removing anything. ${v.reason ?? ""}`.trim());
      return result(false);
    }
  }

  // Collect credential-store refs before the folder (and config) goes.
  const tokenRefs = keepSettings ? [] : collectTokenStoreRefs(settings, errors);

  // 1. Server-side relay revocation, best effort, before local
  //    secrets are deleted (disable needs the relay secret).
  let relayDisable = opts.relayDisable;
  if (!relayDisable && opts.relayDisableFn) {
    try { relayDisable = await opts.relayDisableFn(); }
    catch { relayDisable = "failed"; }
  }
  if (relayDisable === "disabled") {
    removed.push("Web AI access disabled and connected web AIs revoked on the server");
  } else if (relayDisable === "failed") {
    kept.push(
      "Web AI access could not be revoked on the server (no connection?) — it stays unreachable while this PC is not running the bridge. " +
      "If you reinstall later, turn Web AI access on and off once while online to complete the revocation.",
    );
  }

  // 2. AI client config entries — every detected client, only our
  //    entry, backups saved by removeAiClient as usual.
  const aiOpts: AiClientsOptions = {
    ...(opts.aiClientsOpts ?? {}),
    bridgeCommand: opts.aiClientsOpts?.bridgeCommand ??
      (isSingleExecutable() ? { command: process.execPath } : { command: "node", args: [join(install, "dist", "index.js")] }),
  };
  try {
    for (const client of listAiClients(aiOpts).filter((c) => c.detected)) {
      try {
        const r = await removeAiClient(client.id, aiOpts);
        if (r.changed) {
          aiClientsRemoved.push(client.name);
          removed.push(`Bridge entry removed from ${client.name} config`);
        }
        if (!r.ok) errors.push(`Could not fully remove the bridge entry from ${client.name}: ${r.message}`);
      } catch (e) {
        errors.push(`Could not remove the bridge entry from ${client.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    errors.push(`AI client cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 3. Auto-start entries (wake + relay + desktop shell).
  await removeAutoStartAsync(removed, errors, opts);

  // 4. Feedback: kept only with the settings; a clean delete discards it.
  if (opts.feedbackReason || opts.feedbackText) {
    if (keepSettings) {
      try {
        const p = join(settings, "uninstall-feedback.json");
        ensureParentDir(p);
        writeFileSync(
          p,
          JSON.stringify({ reason: opts.feedbackReason || "", text: opts.feedbackText || "", at: new Date().toISOString() }, null, 2),
          { mode: 0o600 },
        );
        feedbackRecorded = true;
        kept.push(`uninstall-feedback.json in ${settings} (your feedback, local only)`);
      } catch {
        errors.push("Your feedback could not be saved locally.");
      }
    } else {
      kept.push("Your feedback was not kept (settings were deleted; feedback never leaves this PC).");
    }
  }

  if (keepSettings) {
    // Temp uploads + the consumed request still go; settings stay.
    removeIfExists(join(settings, ".gui-uploads"), removed, "Temporary dashboard uploads");
    removeIfExists(join(settings, ".uninstall-request.json"), removed, "Uninstall request (single-use token used up)");
    kept.push(
      `Your Instagram token and settings in ${settings} (you chose "Keep my settings" — reinstalling will reconnect instantly; ` +
      `delete that folder by hand if you change your mind)`,
    );
  } else {
    // 5. OS credential-store entries (Keychain / Secret Service).
    //    DPAPI ciphertext is inside config.json — folder deletion below.
    const deleteEntry = opts.deleteTokenEntry ?? deleteStoredToken;
    for (const ref of tokenRefs) {
      try {
        if (await deleteEntry(ref.stored)) {
          tokenStoreEntriesRemoved.push(ref.label);
          removed.push(`Credential-store entry deleted: ${ref.label}`);
        } else {
          errors.push(`Could not delete the credential-store entry: ${ref.label}. Delete it by hand from your OS credential store.`);
        }
      } catch (e) {
        errors.push(`Could not delete the credential-store entry: ${ref.label} (${e instanceof Error ? e.message : String(e)}).`);
      }
    }
    // Legacy beside-the-program secret copies (packaged installs only —
    // in a source checkout that folder is the repo, never touched).
    const includeLegacy = opts.includeLegacyCopies ?? isSingleExecutable();
    if (includeLegacy && resolve(install) !== resolve(settings)) {
      for (const file of [".env", "config.json", ".wake-secret"]) {
        const p = join(install, file);
        if (!existsSync(p)) continue;
        try {
          rmSync(p, { force: true });
          removed.push(`Old settings copy next to the program file (${file})`);
        } catch {
          errors.push(`Could not delete the old settings copy ${p} — delete it by hand.`);
        }
      }
    }
    // 6. The settings folder itself (validated above).
    try {
      if (existsSync(settings)) {
        rmSync(settings, { recursive: true, force: true });
        removed.push(`Settings folder deleted (${settings}) — Instagram token, config and wake secret gone`);
      } else {
        removed.push(`Settings folder already gone (${settings})`);
      }
      settingsDeleted = !existsSync(settings);
      if (!settingsDeleted) errors.push(`Settings folder ${settings} could not be fully deleted — delete it by hand.`);
    } catch (e) {
      errors.push(`Settings folder ${settings} could not be deleted (${e instanceof Error ? e.message : String(e)}) — delete it by hand.`);
    }
  }

  removed.push("Bridge, wake helper and web relay stopped (server exits after this response)");
  kept.push(
    `Program file in ${install} — delete it (and uninstall.html next to it) by hand to finish; ` +
    `on Windows a running program cannot delete its own files.`,
  );
  return result(errors.length === 0);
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
