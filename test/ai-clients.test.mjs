/**
 * ai-clients.test.mjs — one-click local AI connect: detection, safe
 * config merge (JSON + TOML), backup, remove, corrupt refusal.
 * Temp home dirs only; no real client config is touched.
 * Run after `npm run build`: node --test test/ai-clients.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const { listAiClients, addAiClient, removeAiClient } = await import("../dist/ai-clients.js");

const CMD = { command: "C:\\Bridge\\instagram-mcp-bridge.exe" };
const noCli = () => null;

function home() { return mkdtempSync(join(tmpdir(), "ig-bridge-ai-")); }
function opts(h, extra = {}) {
  return { homeDir: h, platform: "linux", env: {}, bridgeCommand: CMD, whichFn: noCli, ...extra };
}
function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function backupsNear(path) {
  return readdirSync(dirname(path)).filter((f) => f.includes(".bak-"));
}

test("detection: config dir/file and CLI presence; undetected listed", () => {
  const h = home();
  mkdirSync(join(h, ".cursor"), { recursive: true });
  write(join(h, ".gemini", "settings.json"), "{}");
  const clients = listAiClients(opts(h, { whichFn: (n) => (n === "claude" ? "/usr/bin/claude" : null) }));
  const byId = Object.fromEntries(clients.map((c) => [c.id, c]));
  assert.equal(byId["cursor"].detected, true);
  assert.equal(byId["gemini-cli"].detected, true);
  assert.equal(byId["claude-code"].detected, true); // via CLI
  assert.equal(byId["codex"].detected, false);
  assert.equal(byId["windsurf"].detected, false);
  assert.ok(clients.every((c) => !c.connected));
  assert.equal(clients.length, 7);
});

test("JSON merge preserves other servers/settings, backs up, idempotent, remove restores", async () => {
  const h = home();
  const path = join(h, ".cursor", "mcp.json");
  write(path, JSON.stringify({
    theme: "dark",
    mcpServers: { other: { command: "other-tool", args: ["--x"] } },
  }, null, 2));

  const r1 = await addAiClient("cursor", opts(h));
  assert.equal(r1.ok, true);
  assert.equal(r1.changed, true);
  assert.equal(r1.backups.length, 1);
  assert.ok(existsSync(r1.backups[0]));
  let cfg = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(cfg.theme, "dark");
  assert.deepEqual(cfg.mcpServers.other, { command: "other-tool", args: ["--x"] });
  assert.deepEqual(cfg.mcpServers["instagram-bridge"], { command: CMD.command });
  assert.ok(!JSON.stringify(cfg).match(/token|secret/i), "no secret in config");

  // Idempotent: second add changes nothing, no new backup.
  const before = readFileSync(path, "utf8");
  const r2 = await addAiClient("cursor", opts(h));
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(backupsNear(path).length, 1);

  const rm = await removeAiClient("cursor", opts(h));
  assert.equal(rm.ok, true);
  assert.equal(rm.changed, true);
  cfg = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(cfg.mcpServers["instagram-bridge"], undefined);
  assert.deepEqual(cfg.mcpServers.other, { command: "other-tool", args: ["--x"] });
  assert.equal(cfg.theme, "dark");

  const rm2 = await removeAiClient("cursor", opts(h));
  assert.equal(rm2.changed, false);
});

test("JSON add creates missing config + dirs; VS Code writes portable + user file", async () => {
  const h = home();
  mkdirSync(join(h, ".config", "Code", "User"), { recursive: true });
  write(join(h, ".config", "Code", "User", "mcp.json"),
    JSON.stringify({ servers: { keep: { command: "keep" } } }));
  const r = await addAiClient("vscode", opts(h));
  assert.equal(r.ok, true);
  const portable = JSON.parse(readFileSync(join(h, ".copilot", "mcp-config.json"), "utf8"));
  assert.deepEqual(portable.mcpServers["instagram-bridge"], { command: CMD.command });
  const userFile = JSON.parse(readFileSync(join(h, ".config", "Code", "User", "mcp.json"), "utf8"));
  assert.deepEqual(userFile.servers.keep, { command: "keep" });
  assert.deepEqual(userFile.servers["instagram-bridge"], { command: CMD.command });

  const rm = await removeAiClient("vscode", opts(h));
  assert.equal(rm.ok, true);
  assert.equal(JSON.parse(readFileSync(join(h, ".copilot", "mcp-config.json"), "utf8")).mcpServers["instagram-bridge"], undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(h, ".config", "Code", "User", "mcp.json"), "utf8")).servers.keep, { command: "keep" });
});

test("corrupt JSON config is refused, never overwritten", async () => {
  const h = home();
  const path = join(h, ".gemini", "settings.json");
  const corrupt = '{ "mcpServers": { /* comment */ } }';
  write(path, corrupt);
  await assert.rejects(() => addAiClient("gemini-cli", opts(h)), /could not be read as JSON/);
  assert.equal(readFileSync(path, "utf8"), corrupt);
  assert.equal(backupsNear(path).length, 0);
  const listed = listAiClients(opts(h)).find((c) => c.id === "gemini-cli");
  assert.ok(listed.configError);
  assert.equal(listed.connected, false);
});

test("Codex TOML: append, preserve other sections, update in place, remove", async () => {
  const h = home();
  const path = join(h, ".codex", "config.toml");
  write(path, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n');
  const r = await addAiClient("codex", opts(h));
  assert.equal(r.ok, true);
  let text = readFileSync(path, "utf8");
  assert.match(text, /model = "gpt-5"/);
  assert.match(text, /\[mcp_servers\.other\]\ncommand = "other"/);
  assert.match(text, /\[mcp_servers\.instagram-bridge\]\ncommand = "C:\\\\Bridge\\\\instagram-mcp-bridge\.exe"/);
  assert.equal(backupsNear(path).length, 1);

  // Idempotent.
  const r2 = await addAiClient("codex", opts(h));
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(path, "utf8"), text);

  // Stale command gets updated in place, other keys in section kept.
  write(path, text.replace("C:\\\\Bridge\\\\instagram-mcp-bridge.exe", "C:\\\\Old\\\\bridge.exe")
    .replace("[mcp_servers.instagram-bridge]", "[mcp_servers.instagram-bridge]\nenabled = true"));
  const r3 = await addAiClient("codex", opts(h));
  assert.equal(r3.changed, true);
  text = readFileSync(path, "utf8");
  assert.match(text, /enabled = true/);
  assert.ok(!text.includes("Old"));
  assert.equal((text.match(/\[mcp_servers\.instagram-bridge\]/g) || []).length, 1);

  const rm = await removeAiClient("codex", opts(h));
  assert.equal(rm.ok, true);
  text = readFileSync(path, "utf8");
  assert.ok(!text.includes("instagram-bridge"));
  assert.match(text, /\[mcp_servers\.other\]/);
  assert.match(text, /model = "gpt-5"/);
});

test("dev-mode command with args round-trips (JSON + TOML)", async () => {
  const h = home();
  const cmd = { command: "node", args: ["/bridge/dist/index.js"] };
  await addAiClient("cursor", opts(h, { bridgeCommand: cmd }));
  const cfg = JSON.parse(readFileSync(join(h, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cfg.mcpServers["instagram-bridge"], cmd);
  await addAiClient("codex", opts(h, { bridgeCommand: cmd }));
  const text = readFileSync(join(h, ".codex", "config.toml"), "utf8");
  assert.match(text, /command = "node"/);
  assert.match(text, /args = \["\/bridge\/dist\/index\.js"\]/);
  assert.equal(listAiClients(opts(h, { bridgeCommand: cmd })).find((c) => c.id === "codex").connected, true);
});

test("CLI preferred when installed and no config yet; merge fallback on CLI failure", async () => {
  const h = home();
  const calls = [];
  const okRunner = async (file, args) => {
    calls.push([file, args]);
    // Simulate the CLI creating its config file.
    write(join(h, ".claude.json"), JSON.stringify({
      mcpServers: { "instagram-bridge": { command: CMD.command } },
    }));
    return true;
  };
  const r = await addAiClient("claude-code", opts(h, {
    whichFn: (n) => (n === "claude" ? "/usr/bin/claude" : null),
    cliRunner: okRunner,
  }));
  assert.equal(r.ok, true);
  assert.equal(r.viaCli, true);
  assert.deepEqual(calls[0][1].slice(0, 4), ["mcp", "add", "--scope", "user"]);

  const h2 = home();
  const r2 = await addAiClient("codex", opts(h2, {
    whichFn: (n) => (n === "codex" ? "/usr/bin/codex" : null),
    cliRunner: async () => false,
  }));
  assert.equal(r2.ok, true);
  assert.equal(r2.viaCli, false);
  assert.ok(existsSync(join(h2, ".codex", "config.toml")), "merge fallback wrote config");
});

test("Windows + macOS config paths", () => {
  const h = home();
  const win = listAiClients({
    homeDir: h, platform: "win32", bridgeCommand: CMD, whichFn: noCli,
    env: { APPDATA: join(h, "AppData", "Roaming"), LOCALAPPDATA: join(h, "AppData", "Local") },
  });
  const winById = Object.fromEntries(win.map((c) => [c.id, c]));
  assert.match(winById["claude-desktop"].configPaths[0], /AppData.*Roaming.*Claude.*claude_desktop_config\.json/);
  assert.match(winById["vscode"].configPaths[1], /Code.*User.*mcp\.json/);
  assert.match(winById["codex"].configPaths[0], /\.codex.*config\.toml/);

  const mac = listAiClients({ homeDir: h, platform: "darwin", env: {}, bridgeCommand: CMD, whichFn: noCli });
  const macById = Object.fromEntries(mac.map((c) => [c.id, c]));
  assert.match(macById["claude-desktop"].configPaths[0], /Library.*Application Support.*Claude/);
  assert.match(macById["cursor"].configPaths[0], /\.cursor.*mcp\.json/);
});

test("Windsurf best-effort: existing Devin config is the one updated", async () => {
  const h = home();
  const devin = join(h, ".config", "devin", "mcp_config.json");
  write(devin, JSON.stringify({ mcpServers: {} }));
  const r = await addAiClient("windsurf", opts(h));
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(devin, "utf8")).mcpServers["instagram-bridge"], { command: CMD.command });
  assert.ok(!existsSync(join(h, ".codeium", "windsurf", "mcp_config.json")));
});
