/**
 * ai-clients.ts — one-click "Connect your AI" for local MCP clients.
 *
 * Detects installed MCP clients on this computer and adds/removes only
 * the `instagram-bridge` entry in their user config. Safety rules:
 *  - back up the config file before any change (timestamped copy)
 *  - merge only our entry; every other server/setting is preserved
 *  - atomic write (temp file + rename in the same directory)
 *  - corrupt/unparseable config is refused, never overwritten
 *  - idempotent: adding when already connected changes nothing
 *  - no secret is ever written (the Instagram token stays in the
 *    bridge's OS credential store; clients only launch the binary)
 *  - when a client's own CLI is present and no config file exists yet,
 *    prefer ` <cli> mcp add` so the client creates its own file.
 *
 * Web AIs (Claude.ai / ChatGPT / Gemini) are NOT handled here — they
 * need a public HTTPS endpoint + OAuth relay, a later build. The GUI
 * shows them honestly as "Coming soon".
 */
import { execFile } from "node:child_process";
import { renameSyncWithFallback } from "./fs-utils.js";
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const BRIDGE_ENTRY = "instagram-bridge";

export interface BridgeCommand {
  command: string;
  args?: string[];
}

export interface AiClientStatus {
  id: string;
  name: string;
  detected: boolean;
  connected: boolean;
  /** Config file(s) we manage for this client (for display/support). */
  configPaths: string[];
  /** Short professional-English hint (restart needed, download, …). */
  hint: string;
  downloadUrl?: string;
  /** Set when a config exists but cannot be parsed — Add is refused. */
  configError?: string;
}

export interface AiClientsOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  bridgeCommand: BridgeCommand;
  /** Injectable CLI runner (tests). Resolves true on success. */
  cliRunner?: (file: string, args: string[]) => Promise<boolean>;
  /** Injectable PATH lookup (tests). */
  whichFn?: (name: string) => string | null;
}

interface Target {
  path: string;
  format: "json" | "toml";
  rootKey?: string; // JSON only
}

interface ClientDef {
  id: string;
  name: string;
  downloadUrl: string;
  restartHint: string;
  cli?: { name: string; addArgs: (cmd: BridgeCommand) => string[] };
  /** All candidate config targets, best first. */
  targets: (ctx: Ctx) => Target[];
  /** Extra detection signals (dirs that mean "installed"). */
  detectDirs: (ctx: Ctx) => string[];
  /** Which targets Add writes to (default: first target only). */
  writeTargets?: (ctx: Ctx, all: Target[]) => Target[];
}

interface Ctx {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}

function appData(ctx: Ctx): string {
  if (ctx.platform === "win32") return ctx.env.APPDATA ?? join(ctx.home, "AppData", "Roaming");
  if (ctx.platform === "darwin") return join(ctx.home, "Library", "Application Support");
  return ctx.env.XDG_CONFIG_HOME ?? join(ctx.home, ".config");
}

const CLIENTS: ClientDef[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    downloadUrl: "https://claude.com/product/claude-code",
    restartHint: "Restart Claude Code (or start a new session) after adding.",
    cli: {
      name: "claude",
      addArgs: (c) => ["mcp", "add", "--scope", "user", BRIDGE_ENTRY, "--", c.command, ...(c.args ?? [])],
    },
    targets: (ctx) => [{ path: join(ctx.home, ".claude.json"), format: "json", rootKey: "mcpServers" }],
    detectDirs: (ctx) => [join(ctx.home, ".claude")],
  },
  {
    id: "codex",
    name: "Codex",
    downloadUrl: "https://openai.com/codex",
    restartHint: "Restart Codex after adding.",
    cli: {
      name: "codex",
      addArgs: (c) => ["mcp", "add", BRIDGE_ENTRY, "--", c.command, ...(c.args ?? [])],
    },
    targets: (ctx) => [{ path: join(ctx.home, ".codex", "config.toml"), format: "toml" }],
    detectDirs: (ctx) => [join(ctx.home, ".codex")],
  },
  {
    id: "vscode",
    name: "VS Code / Copilot",
    downloadUrl: "https://code.visualstudio.com",
    restartHint: "Restart VS Code, then check the MCP servers list.",
    targets: (ctx) => [
      { path: join(ctx.home, ".copilot", "mcp-config.json"), format: "json", rootKey: "mcpServers" },
      { path: join(appData(ctx), "Code", "User", "mcp.json"), format: "json", rootKey: "servers" },
    ],
    detectDirs: (ctx) => [join(ctx.home, ".copilot"), join(appData(ctx), "Code", "User")],
    // Portable Copilot config is the future-proof location; also update
    // the VS Code user file when VS Code is present so either reader works.
    writeTargets: (ctx, all) =>
      existsSync(join(appData(ctx), "Code", "User")) ? all : [all[0]],
  },
  {
    id: "cursor",
    name: "Cursor",
    downloadUrl: "https://cursor.com",
    restartHint: "Restart Cursor and enable the server in Settings → MCP if asked.",
    targets: (ctx) => [{ path: join(ctx.home, ".cursor", "mcp.json"), format: "json", rootKey: "mcpServers" }],
    detectDirs: (ctx) => [join(ctx.home, ".cursor")],
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    downloadUrl: "https://claude.com/download",
    restartHint: "Fully quit and reopen Claude Desktop after adding.",
    targets: (ctx) => {
      const out: Target[] = [
        { path: join(appData(ctx), "Claude", "claude_desktop_config.json"), format: "json", rootKey: "mcpServers" },
      ];
      // Windows packaged-app path bug: config may live under Packages\Claude_*\…
      if (ctx.platform === "win32") {
        const local = ctx.env.LOCALAPPDATA ?? join(ctx.home, "AppData", "Local");
        try {
          for (const name of readdirSync(join(local, "Packages"))) {
            if (/^Claude_/i.test(name)) {
              out.push({
                path: join(local, "Packages", name, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"),
                format: "json", rootKey: "mcpServers",
              });
            }
          }
        } catch { /* no Packages dir */ }
      }
      return out;
    },
    detectDirs: (ctx) => [join(appData(ctx), "Claude")],
    // Write to whichever config already exists; else the standard path.
    writeTargets: (_ctx, all) => {
      const existing = all.filter((t) => existsSync(t.path));
      return existing.length ? existing : [all[0]];
    },
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    downloadUrl: "https://github.com/google-gemini/gemini-cli",
    restartHint: "Restart Gemini CLI after adding.",
    cli: {
      name: "gemini",
      addArgs: (c) => ["mcp", "add", BRIDGE_ENTRY, c.command, ...(c.args ?? [])],
    },
    targets: (ctx) => [{ path: join(ctx.home, ".gemini", "settings.json"), format: "json", rootKey: "mcpServers" }],
    detectDirs: (ctx) => [join(ctx.home, ".gemini")],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    downloadUrl: "https://windsurf.com",
    restartHint: "Restart Windsurf. If the server does not appear, open Cascade → Configure → View raw config to verify.",
    targets: (ctx) => [
      { path: join(ctx.home, ".codeium", "windsurf", "mcp_config.json"), format: "json", rootKey: "mcpServers" },
      ctx.platform === "win32"
        ? { path: join(appData(ctx), "devin", "mcp_config.json"), format: "json", rootKey: "mcpServers" }
        : { path: join(ctx.home, ".config", "devin", "mcp_config.json"), format: "json", rootKey: "mcpServers" },
    ],
    detectDirs: (ctx) => [
      join(ctx.home, ".codeium", "windsurf"),
      ctx.platform === "win32" ? join(appData(ctx), "devin") : join(ctx.home, ".config", "devin"),
    ],
    // Best-effort: update whichever config exists; if both, both; if
    // neither, the classic Codeium path.
    writeTargets: (_ctx, all) => {
      const existing = all.filter((t) => existsSync(t.path));
      return existing.length ? existing : [all[0]];
    },
  },
];

/* ---------------- helpers ---------------- */

function whichDefault(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  // Windows env vars are case-insensitive (PATH vs Path) and PATH
  // entries are sometimes quoted — handle both so detection works
  // when the install folder contains spaces.
  const rawPath = env.PATH ?? env.Path ?? env.path ?? "";
  const dirs = rawPath.split(platform === "win32" ? ";" : ":").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try { if (existsSync(p) && statSync(p).isFile()) return p; } catch { /* skip */ }
    }
  }
  return null;
}

function defaultCliRunner(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, windowsHide: true }, (err) => resolve(!err));
  });
}

function desiredEntry(cmd: BridgeCommand): Record<string, unknown> {
  return cmd.args?.length ? { command: cmd.command, args: cmd.args } : { command: cmd.command };
}

function entryMatches(entry: unknown, cmd: BridgeCommand): boolean {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  if (e.command !== cmd.command) return false;
  const args = Array.isArray(e.args) ? e.args.map(String) : [];
  return JSON.stringify(args) === JSON.stringify(cmd.args ?? []);
}

function backupFile(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let dest = `${path}.bak-${stamp}`;
  for (let i = 1; existsSync(dest); i++) dest = `${path}.bak-${stamp}-${i}`;
  copyFileSync(path, dest);
  return dest;
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch { /* new file */ }
  writeFileSync(tmp, content, { mode });
  renameSyncWithFallback(tmp, path);
}

class ConfigError extends Error {}

/* ---------------- JSON targets ---------------- */

function readJsonConfig(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf-8");
  if (!text.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new ConfigError(
      `The config file ${path} could not be read as JSON (it may contain comments or an error). ` +
      `Nothing was changed — please fix that file, or add the bridge manually with the copy-paste config below.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`The config file ${path} is not a JSON object. Nothing was changed.`);
  }
  return parsed as Record<string, unknown>;
}

function jsonEntry(path: string, rootKey: string): unknown {
  const cfg = readJsonConfig(path);
  const root = cfg?.[rootKey];
  if (!root || typeof root !== "object" || Array.isArray(root)) return undefined;
  return (root as Record<string, unknown>)[BRIDGE_ENTRY];
}

function jsonAdd(t: Target, cmd: BridgeCommand): { changed: boolean; backup?: string } {
  const cfg = readJsonConfig(t.path) ?? {};
  const rootKey = t.rootKey ?? "mcpServers";
  const root = cfg[rootKey];
  if (root !== undefined && (typeof root !== "object" || root === null || Array.isArray(root))) {
    throw new ConfigError(`"${rootKey}" in ${t.path} is not an object. Nothing was changed.`);
  }
  const servers = (root ?? {}) as Record<string, unknown>;
  if (entryMatches(servers[BRIDGE_ENTRY], cmd)) return { changed: false };
  const backup = existsSync(t.path) ? backupFile(t.path) : undefined;
  servers[BRIDGE_ENTRY] = desiredEntry(cmd);
  cfg[rootKey] = servers;
  atomicWrite(t.path, JSON.stringify(cfg, null, 2) + "\n");
  return { changed: true, backup };
}

function jsonRemove(t: Target): { changed: boolean; backup?: string } {
  const cfg = readJsonConfig(t.path);
  if (!cfg) return { changed: false };
  const rootKey = t.rootKey ?? "mcpServers";
  const root = cfg[rootKey];
  if (!root || typeof root !== "object" || Array.isArray(root)) return { changed: false };
  const servers = root as Record<string, unknown>;
  if (!(BRIDGE_ENTRY in servers)) return { changed: false };
  const backup = backupFile(t.path);
  delete servers[BRIDGE_ENTRY];
  cfg[rootKey] = servers;
  atomicWrite(t.path, JSON.stringify(cfg, null, 2) + "\n");
  return { changed: true, backup };
}

/* ---------------- TOML target (Codex) ---------------- */

const TOML_HEADER = /^\s*\[mcp_servers\.instagram-bridge\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

function tomlString(v: string): string {
  return JSON.stringify(v); // valid TOML basic string for our values
}

function tomlSection(text: string): { start: number; end: number; lines: string[] } | null {
  const lines = text.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (TOML_HEADER.test(lines[i])) {
      if (start >= 0) throw new ConfigError("The Codex config has a duplicate [mcp_servers.instagram-bridge] section. Nothing was changed.");
      start = i;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_HEADER.test(lines[i])) { end = i; break; }
  }
  return { start, end, lines };
}

function tomlEntry(path: string): { command?: string; args: string[] } | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf-8");
  const sec = tomlSection(text);
  if (!sec) return undefined;
  let command: string | undefined;
  let args: string[] = [];
  for (const line of sec.lines.slice(sec.start + 1, sec.end)) {
    const m = line.match(/^\s*(command|args)\s*=\s*(.+?)\s*(?:#.*)?$/);
    if (!m) continue;
    try {
      const v = JSON.parse(m[2]) as unknown;
      if (m[1] === "command" && typeof v === "string") command = v;
      if (m[1] === "args" && Array.isArray(v)) args = v.map(String);
    } catch { /* single-quoted TOML etc. — treated as not matching */ }
  }
  return { command, args };
}

function tomlAdd(t: Target, cmd: BridgeCommand): { changed: boolean; backup?: string } {
  const existing = tomlEntry(t.path);
  if (existing && existing.command === cmd.command &&
      JSON.stringify(existing.args) === JSON.stringify(cmd.args ?? [])) {
    return { changed: false };
  }
  const text = existsSync(t.path) ? readFileSync(t.path, "utf-8") : "";
  if (/^\s*mcp_servers\s*=/m.test(text)) {
    throw new ConfigError("The Codex config defines mcp_servers inline. Nothing was changed — please add the bridge manually.");
  }
  const backup = existsSync(t.path) ? backupFile(t.path) : undefined;
  const cmdLine = `command = ${tomlString(cmd.command)}`;
  const argsLine = cmd.args?.length ? `args = [${cmd.args.map(tomlString).join(", ")}]` : null;
  const sec = tomlSection(text);
  let out: string;
  if (!sec) {
    const block = ["[mcp_servers.instagram-bridge]", cmdLine, ...(argsLine ? [argsLine] : []), ""].join("\n");
    out = text && !text.endsWith("\n") ? `${text}\n\n${block}` : `${text}${text ? "\n" : ""}${block}`;
  } else {
    const body = sec.lines.slice(sec.start + 1, sec.end)
      .filter((l) => !/^\s*(command|args)\s*=/.test(l));
    // Drop trailing blank lines of the old section; re-add one separator.
    while (body.length && body[body.length - 1].trim() === "") body.pop();
    const newSec = [sec.lines[sec.start], cmdLine, ...(argsLine ? [argsLine] : []), ...body, ""];
    out = [...sec.lines.slice(0, sec.start), ...newSec, ...sec.lines.slice(sec.end)].join("\n");
  }
  atomicWrite(t.path, out);
  return { changed: true, backup };
}

function tomlRemove(t: Target): { changed: boolean; backup?: string } {
  if (!existsSync(t.path)) return { changed: false };
  const text = readFileSync(t.path, "utf-8");
  const sec = tomlSection(text);
  if (!sec) return { changed: false };
  const backup = backupFile(t.path);
  const rest = [...sec.lines.slice(0, sec.start), ...sec.lines.slice(sec.end)];
  atomicWrite(t.path, rest.join("\n").replace(/\n{3,}/g, "\n\n"));
  return { changed: true, backup };
}

/* ---------------- public API ---------------- */

function ctxOf(opts: AiClientsOptions): Ctx {
  return {
    home: opts.homeDir ?? homedir(),
    platform: opts.platform ?? process.platform,
    env: opts.env ?? process.env,
  };
}

function targetConnected(t: Target, cmd: BridgeCommand): boolean {
  if (t.format === "toml") {
    const e = tomlEntry(t.path);
    return !!e && e.command === cmd.command &&
      JSON.stringify(e.args) === JSON.stringify(cmd.args ?? []);
  }
  return entryMatches(jsonEntry(t.path, t.rootKey ?? "mcpServers"), cmd);
}

export function listAiClients(opts: AiClientsOptions): AiClientStatus[] {
  const ctx = ctxOf(opts);
  const which = opts.whichFn ?? ((n: string) => whichDefault(n, ctx.env, ctx.platform));
  return CLIENTS.map((def) => {
    const targets = def.targets(ctx);
    const cliPath = def.cli ? which(def.cli.name) : null;
    const detected =
      !!cliPath ||
      targets.some((t) => existsSync(t.path)) ||
      def.detectDirs(ctx).some((d) => existsSync(d));
    let connected = false;
    let configError: string | undefined;
    try {
      connected = targets.some((t) => targetConnected(t, opts.bridgeCommand));
    } catch (e) {
      configError = e instanceof Error ? e.message : String(e);
    }
    return {
      id: def.id,
      name: def.name,
      detected,
      connected,
      configPaths: targets.map((t) => t.path),
      hint: detected ? def.restartHint : "Not found on this computer.",
      downloadUrl: def.downloadUrl,
      ...(configError ? { configError } : {}),
    };
  });
}

export interface AiClientActionResult {
  ok: boolean;
  client: AiClientStatus;
  changed: boolean;
  backups: string[];
  viaCli?: boolean;
  message: string;
}

function findDef(id: string): ClientDef {
  const def = CLIENTS.find((c) => c.id === id);
  if (!def) throw new Error(`Unknown AI client: ${id}`);
  return def;
}

export async function addAiClient(id: string, opts: AiClientsOptions): Promise<AiClientActionResult> {
  const def = findDef(id);
  const ctx = ctxOf(opts);
  const targets = def.targets(ctx);
  const write = def.writeTargets ? def.writeTargets(ctx, targets) : [targets[0]];
  const backups: string[] = [];
  let changed = false;
  let viaCli = false;

  // Prefer the client's own CLI when it is installed and there is no
  // config file yet for it to merge into (the client creates its file).
  const which = opts.whichFn ?? ((n: string) => whichDefault(n, ctx.env, ctx.platform));
  const cliPath = def.cli ? which(def.cli.name) : null;
  const anyConfig = targets.some((t) => existsSync(t.path));
  if (def.cli && cliPath && !anyConfig) {
    const run = opts.cliRunner ?? defaultCliRunner;
    viaCli = await run(cliPath, def.cli.addArgs(opts.bridgeCommand));
    changed = viaCli;
    // If the CLI failed, fall through to the safe file merge below.
  }
  if (!viaCli) {
    for (const t of write) {
      const r = t.format === "toml" ? tomlAdd(t, opts.bridgeCommand) : jsonAdd(t, opts.bridgeCommand);
      changed = changed || r.changed;
      if (r.backup) backups.push(r.backup);
    }
  }
  const client = listAiClients(opts).find((c) => c.id === id)!;
  return {
    ok: client.connected,
    client, changed, backups, viaCli,
    message: client.connected
      ? changed
        ? `Connected. ${def.restartHint}`
        : "Already connected — nothing was changed."
      : `Could not connect ${def.name}. Please use the copy-paste config below.`,
  };
}

export async function removeAiClient(id: string, opts: AiClientsOptions): Promise<AiClientActionResult> {
  const def = findDef(id);
  const ctx = ctxOf(opts);
  const targets = def.targets(ctx);
  const backups: string[] = [];
  let changed = false;
  // Remove from every candidate config so no stale entry survives.
  for (const t of targets) {
    if (!existsSync(t.path)) continue;
    const r = t.format === "toml" ? tomlRemove(t) : jsonRemove(t);
    changed = changed || r.changed;
    if (r.backup) backups.push(r.backup);
  }
  const client = listAiClients(opts).find((c) => c.id === id)!;
  return {
    ok: !client.connected,
    client, changed, backups,
    message: changed
      ? `Removed from ${def.name}. ${def.restartHint}`
      : `The bridge was not in ${def.name}'s config — nothing was changed.`,
  };
}
