/**
 * status.ts — friendly first-run / double-click screen.
 *
 * The binary is an MCP stdio server: double-clicking it used to show
 * nothing at all. When launched interactively (a real terminal, no
 * MCP client on stdin) index.ts prints this instead and exits.
 * An AI client launches it over pipes, so the MCP protocol is never
 * touched. `--status` forces this screen from any terminal.
 *
 * Shows status + next steps only — never a token.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDir, config, isSingleExecutable } from "./config.js";
import { listAccountsPublic } from "./accounts.js";
import { getAutostartStatus } from "./startup.js";
import { bridgePowerStatus } from "./power.js";
import { approvalModeStatus } from "./approval.js";

/** The command a user/AI config should use to launch this install. */
/** Absolute path of the built entry (dev installs); the binary itself when packaged. */
export function entryPath(): string {
  return isSingleExecutable() ? process.execPath : join(dirname(fileURLToPath(import.meta.url)), "index.js");
}

export function launchCommand(): string {
  return isSingleExecutable() ? process.execPath : `node ${entryPath()}`;
}

export function buildStatusText(): string {
  const accounts = listAccountsPublic();
  const cmd = launchCommand();
  const lines: string[] = [
    "Instagram Posting MCP Bridge — status",
    "=====================================",
    "",
    `Mode: ${config.dryRun ? "dry-run (IG_DRY_RUN=true — nothing will really post)" : "live"}`,
    `Approval mode: ${approvalModeStatus().approval_mode} — ${approvalModeStatus().description}`,
    `Power: ${bridgePowerStatus().status}`,
    bridgePowerStatus().note,
    `Startup: ${getAutostartStatus().summary}`,
    `Settings folder: ${configDir()} (kept across updates — replacing the program file does not disconnect Instagram)`,
    `Program: ${launchCommand()}`,
    "",
  ];
  if (accounts.length === 0) {
    lines.push(
      "Instagram: no account connected yet.",
      "",
      "Next step — one-click Connect Instagram (app team / invited testers now;",
      "public access after Meta App Review). Double-click for the dashboard, or:",
      `  ${cmd} --connect`,
      "",
      "Alternative — guided setup with your OWN Meta App (~10-15 min):",
      `  ${cmd} --setup`,
      "",
    );
  } else {
    lines.push("Instagram accounts connected:");
    for (const a of accounts) {
      const expiry = a.token_expires_in_days === null
        ? ""
        : a.token_expires_soon
          ? ` — token expires in ${a.token_expires_in_days} day(s), refresh soon: ${cmd} --setup`
          : ` — token valid ~${a.token_expires_in_days} more day(s)`;
      lines.push(`  @${a.username}${a.is_default ? " (default)" : ""}${expiry}`);
    }
    lines.push("");
  }
  lines.push(
    "This program has no window of its own — your AI talks to it.",
    "Connect your AI by adding this to its MCP config (Claude Code / Codex / VS Code):",
    "",
    JSON.stringify(
      { mcpServers: { "instagram-bridge": { command: isSingleExecutable() ? process.execPath : "node", ...(isSingleExecutable() ? {} : { args: [entryPath()] }) } } },
      null, 2,
    ),
    "",
    "Then tell your AI: \"post this reel to Instagram\" — in ask/draft approval mode it will show you the post for approval first; in auto mode it publishes directly.",
    "",
    "Other commands:",
    `  ${cmd} --setup        guided setup / refresh token (your own Meta App, ~10-15 min)`,
    `  ${cmd} --connect      one-click Connect Instagram (team/testers now, public after App Review)`,
    `  ${cmd} --list-tools   show the tools your AI can use`,
    `  ${cmd} --help         all options`,
    "",
  );
  return lines.join("\n");
}
