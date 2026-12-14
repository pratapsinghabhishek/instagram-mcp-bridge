/**
 * clean-uninstall.test.mjs — clean uninstall (GUI + --uninstall-cleanup
 * sidecar): AI entries, auto-start (wake/relay/shell), relay disable,
 * settings folder + credential-store entries, --keep-settings,
 * settings-path validation. Temp dirs only; no real token/network.
 * Run after `npm run build`: node --test test/clean-uninstall.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, symlinkSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "ig-bridge-clean-"));
const guiSettings = join(root, "gui", "instagram-posting-bridge");
mkdirSync(guiSettings, { recursive: true });
process.env.BRIDGE_HOME = guiSettings;
process.env.BRIDGE_TOKEN_STORE = "off";

const { performCleanUninstall, validateSettingsDirForDeletion } = await import("../dist/uninstall.js");
const { addAiClient } = await import("../dist/ai-clients.js");
const { RelayClient } = await import("../dist/relay.js");
const { startGui } = await import("../dist/gui.js");

const bridgeRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const CMD = { command: "node", args: ["/opt/bridge/dist/index.js"] };

function seedSettings(settings) {
  mkdirSync(join(settings, ".gui-uploads"), { recursive: true });
  writeFileSync(join(settings, "config.json"), JSON.stringify({
    accounts: [
      { id: "creator", username: "creator.one", ig_user_id: "1", token_ref: "keychain:creator" },
      { id: "second", username: "second.user", ig_user_id: "2", ig_access_token_dpapi: "DPAPI_CIPHERTEXT" },
    ],
    default_account_id: "creator",
    relay: { relay_id: "relayid1234567890", relay_secret_ref: "secret-service:relay1", enabled: true },
  }, null, 2));
  writeFileSync(join(settings, ".env"), "IG_DRY_RUN=false\n");
  writeFileSync(join(settings, ".wake-secret"), "wake-secret");
  writeFileSync(join(settings, ".gui-uploads", "x.mp4"), "x");
}

async function seedAiHome(aiHome) {
  for (const d of [".cursor", ".codex"]) mkdirSync(join(aiHome, d), { recursive: true });
  const opts = { homeDir: aiHome, platform: "linux", env: {}, whichFn: () => null, bridgeCommand: CMD };
  // A foreign server that must survive cleanup.
  writeFileSync(join(aiHome, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2));
  for (const id of ["cursor", "codex", "claude-code"]) {
    const r = await addAiClient(id, opts);
    assert.equal(r.ok, true, `seed ${id}`);
  }
  return opts;
}

function seedAutostartLinux(home) {
  const files = [
    join(home, ".config", "autostart", "instagram-mcp-bridge.desktop"),
    join(home, ".config", "autostart", "instagram-mcp-bridge-relay.desktop"),
    join(home, ".config", "autostart", "instagram-mcp-bridge-shell.desktop"),
    join(home, ".config", "systemd", "user", "instagram-mcp-bridge.service"),
    join(home, ".config", "systemd", "user", "instagram-mcp-bridge-relay.service"),
    join(home, ".config", "systemd", "user", "instagram-mcp-bridge-shell.service"),
  ];
  for (const f of files) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, "x"); }
  return files;
}

test("clean uninstall (default delete all): AI entries, autostart incl shell, relay, token store, settings folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-all-"));
  const settings = join(dir, "instagram-posting-bridge");
  const install = join(dir, "install");
  const aiHome = join(dir, "home");
  mkdirSync(install, { recursive: true });
  seedSettings(settings);
  const aiOpts = await seedAiHome(aiHome);
  const autostart = seedAutostartLinux(aiHome);
  const deletedEntries = [];

  const r = await performCleanUninstall({
    settingsDir: settings, installDir: install, home: aiHome, platform: "linux",
    aiClientsOpts: aiOpts,
    relayDisableFn: async () => "disabled",
    deleteTokenEntry: async (stored) => { deletedEntries.push(`${stored.kind}:${stored.storedValue}`); return true; },
  });

  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.keepSettings, false);
  assert.equal(r.settingsDeleted, true);
  assert.ok(!existsSync(settings), "settings folder deleted");
  assert.ok(r.removed.some((x) => /Web AI access disabled/.test(x)), "relay disabled server-side");
  for (const name of ["Cursor", "Codex", "Claude Code"]) {
    assert.ok(r.aiClientsRemoved.includes(name), `${name} entry removed`);
  }
  const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"], "cursor bridge entry gone");
  assert.ok(cursorCfg.mcpServers.other, "foreign MCP server preserved");
  assert.ok(!readFileSync(join(aiHome, ".codex", "config.toml"), "utf8").includes("instagram-bridge"));
  const claudeCfg = JSON.parse(readFileSync(join(aiHome, ".claude.json"), "utf8"));
  assert.ok(!claudeCfg.mcpServers?.["instagram-bridge"]);
  for (const f of autostart) assert.ok(!existsSync(f), `${f} removed`);
  assert.deepEqual(deletedEntries.sort(), [
    "dpapi:DPAPI_CIPHERTEXT",
    "keychain:keychain:creator",
    "secret-service:secret-service:relay1",
  ]);
  assert.equal(r.tokenStoreEntriesRemoved.length, 3);
  assert.ok(!JSON.stringify(r).includes("DPAPI_CIPHERTEXT"), "no secret material in result");
});

test("keep-settings: AI entries + autostart still removed, settings + token store kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-keep-"));
  const settings = join(dir, "instagram-posting-bridge");
  const aiHome = join(dir, "home");
  seedSettings(settings);
  const aiOpts = await seedAiHome(aiHome);
  const autostart = seedAutostartLinux(aiHome);
  let tokenDeletes = 0;

  const r = await performCleanUninstall({
    keepSettings: true,
    settingsDir: settings, installDir: join(dir, "install"), home: aiHome, platform: "linux",
    aiClientsOpts: aiOpts,
    relayDisable: "disabled",
    deleteTokenEntry: async () => { tokenDeletes++; return true; },
    feedbackText: "bye",
  });

  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.settingsDeleted, false);
  assert.ok(existsSync(join(settings, "config.json")), "settings kept");
  assert.ok(existsSync(join(settings, "uninstall-feedback.json")), "feedback kept with settings");
  assert.equal(tokenDeletes, 0, "credential-store entries kept");
  assert.ok(r.kept.some((x) => /Keep my settings/.test(x)));
  const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"], "AI entry still removed");
  for (const f of autostart) assert.ok(!existsSync(f));
});

test("path validation: never deletes outside app-data; bad path aborts before removing anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-validate-"));
  const home = join(dir, "home");
  const install = join(dir, "install");
  mkdirSync(home, { recursive: true });
  mkdirSync(install, { recursive: true });
  const v = (p, env = {}) => validateSettingsDirForDeletion(p, { platform: "linux", home, installDir: install, env });

  assert.equal(v("/etc").ok, false);
  assert.equal(v("/").ok, false);
  assert.equal(v(home).ok, false, "home refused");
  assert.equal(v(dir).ok, false, "ancestor of home refused");
  assert.equal(v(install).ok, false, "install folder refused");
  assert.equal(v(join(install, "settings")).ok, false, "inside install refused");
  assert.equal(v("relative/path").ok, false);
  const random = join(dir, "random-folder");
  mkdirSync(random, { recursive: true });
  writeFileSync(join(random, "keep.txt"), "x");
  assert.equal(v(random).ok, false, "unknown folder refused");
  assert.equal(v(join(dir, "instagram-posting-bridge")).ok, true, "known settings name ok");
  assert.equal(v(join(home, ".config", "instagram-posting-bridge")).ok, true, "app-data path ok");
  // Explicit override: ok only when it looks like a settings folder.
  assert.equal(v(random, { BRIDGE_HOME: random }).ok, false, "override without settings files refused");
  writeFileSync(join(random, "config.json"), "{}");
  assert.equal(v(random, { BRIDGE_HOME: random }).ok, true, "override with config.json ok");
  // Symlink refused even with a known name.
  const link = join(dir, "link", "instagram-posting-bridge");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(random, link);
  assert.equal(v(link).ok, false, "symlink refused");

  // performCleanUninstall aborts entirely on a bad path.
  const aiHome = join(dir, "ai-home");
  const aiOpts = await seedAiHome(aiHome);
  const bad = join(dir, "not-settings");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "keep.txt"), "x");
  const r = await performCleanUninstall({
    settingsDir: bad, installDir: install, home: aiHome, platform: "linux",
    aiClientsOpts: aiOpts, env: {},
  });
  assert.equal(r.ok, false);
  assert.ok(existsSync(join(bad, "keep.txt")), "bad folder untouched");
  const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
  assert.ok(cursorCfg.mcpServers["instagram-bridge"], "aborted before AI cleanup too");
});

test("windows: wake + relay + shell Run values deleted, Start Menu shortcut removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-win-"));
  const settings = join(dir, "InstagramPostingBridge");
  const home = join(dir, "home");
  const appData = join(home, "AppData", "Roaming");
  seedSettings(settings);
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const aiOpts = {
    homeDir: home, platform: "win32", env: { APPDATA: appData }, whichFn: () => null, bridgeCommand: CMD,
  };
  assert.equal((await addAiClient("cursor", aiOpts)).ok, true);
  const shortcut = join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Instagram MCP Bridge.lnk");
  mkdirSync(dirname(shortcut), { recursive: true });
  writeFileSync(shortcut, "x");
  const calls = [];

  const r = await performCleanUninstall({
    settingsDir: settings, installDir: join(dir, "install"), home, platform: "win32",
    appDataDir: appData, aiClientsOpts: aiOpts,
    runCommand: async (file, args) => { calls.push([file, ...args]); },
    deleteTokenEntry: async () => true,
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(calls.map((c) => c[4]),
    ["InstagramMCPBridge", "InstagramMCPBridgeRelay", "InstagramMCPBridgeShell"]);
  assert.ok(calls.every((c) => c[0] === "reg" && c[1] === "delete"));
  assert.ok(!existsSync(shortcut));
  assert.ok(!existsSync(settings));
});

function runCleanup(args, env) {
  const child = spawn(process.execPath, [join(bridgeRoot, "dist", "index.js"), ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  return { exited, stdout: () => out, stderr: () => err };
}

function seedCliWorld() {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-cli-"));
  const settings = join(dir, "settings");
  const home = join(dir, "home");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "config.json"), JSON.stringify({
    accounts: [{ id: "creator", username: "creator.one", ig_user_id: "1", ig_access_token: "PLAIN_TOKEN" }],
    relay: { relay_id: "relayid1234567890", relay_secret: "s".repeat(43), enabled: false },
  }));
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { "instagram-bridge": { command: "node" }, other: { command: "x" } } }));
  const autostart = seedAutostartLinux(home);
  return { dir, settings, home, autostart };
}

test("CLI --uninstall-cleanup: deletes all by default, JSON result, exit 0", async () => {
  const { settings, home, autostart } = seedCliWorld();
  const { exited, stdout, stderr } = runCleanup(["--uninstall-cleanup"], {
    BRIDGE_HOME: settings, HOME: home, USERPROFILE: home, BRIDGE_TOKEN_STORE: "off",
  });
  const code = await exited;
  assert.equal(code, 0, stderr());
  const r = JSON.parse(stdout());
  assert.equal(r.ok, true);
  assert.equal(r.settingsDeleted, true);
  assert.ok(!existsSync(settings), "settings folder deleted");
  const cursorCfg = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"] && cursorCfg.mcpServers.other);
  for (const f of autostart) assert.ok(!existsSync(f));
  assert.ok(!stdout().includes("PLAIN_TOKEN"));
});

test("CLI --uninstall-cleanup --keep-settings: settings stay, entries still removed", async () => {
  const { settings, home, autostart } = seedCliWorld();
  const { exited, stdout, stderr } = runCleanup(["--uninstall-cleanup", "--keep-settings"], {
    BRIDGE_HOME: settings, HOME: home, USERPROFILE: home, BRIDGE_TOKEN_STORE: "off",
  });
  assert.equal(await exited, 0, stderr());
  const r = JSON.parse(stdout());
  assert.equal(r.ok, true);
  assert.equal(r.keepSettings, true);
  assert.ok(existsSync(join(settings, "config.json")), "settings kept");
  const cursorCfg = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"]);
  for (const f of autostart) assert.ok(!existsSync(f));
});

test("CLI --uninstall-cleanup refuses a non-settings BRIDGE_HOME (exit 2, nothing deleted)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-refuse-"));
  const notSettings = join(dir, "documents");
  mkdirSync(notSettings, { recursive: true });
  writeFileSync(join(notSettings, "important.txt"), "x");
  const { exited, stdout } = runCleanup(["--uninstall-cleanup"], {
    BRIDGE_HOME: notSettings, HOME: join(dir, "home"), BRIDGE_TOKEN_STORE: "off",
  });
  assert.equal(await exited, 2);
  const r = JSON.parse(stdout());
  assert.equal(r.ok, false);
  assert.ok(existsSync(join(notSettings, "important.txt")), "folder untouched");
});

async function guiUninstall({ keepSettings }) {
  const dir = mkdtempSync(join(tmpdir(), "ig-bridge-clean-gui-"));
  const settings = join(dir, "instagram-posting-bridge");
  const aiHome = join(dir, "home");
  seedSettings(settings);
  // createUninstallRequest writes into BRIDGE_HOME (guiSettings); the
  // GUI deletes dirname(stateConfigPath) = settings.
  const aiOpts = await seedAiHome(aiHome);
  const relay = new RelayClient({
    backendUrl: "https://backend.example",
    configPath: join(settings, "config.json"),
    fetchFn: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }),
    log: () => {},
  });
  const gui = await startGui({
    openBrowser: false, idleMs: 60_000, log: () => {},
    uploadDir: join(settings, ".gui-uploads"), oauthPort: 0,
    configPath: join(settings, "config.json"),
    relayClient: relay,
    aiClientsOpts: { homeDir: aiHome, platform: "linux", env: {}, whichFn: () => null },
    uninstallOpts: { deleteTokenEntry: async () => true },
  });
  const base = `http://127.0.0.1:${gui.port}`;
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Gui-Token": gui.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, j: await r.json() };
  };
  try {
    const page = await (await fetch(gui.url)).text();
    assert.match(page, /Keep my settings/);
    const req = await call("/api/uninstall-request", {});
    assert.equal(req.j.ok, true);
    const uninstallPage = await (await fetch(req.j.url)).text();
    assert.match(uninstallPage, /Keep my settings/);
    assert.match(uninstallPage, /id="keep">/, "keep checkbox present");
    assert.ok(!/id="keep" checked/.test(uninstallPage), "keep checkbox unchecked by default");
    const token = new URL(req.j.url).searchParams.get("token");
    const done = await call("/api/uninstall", { token, keepSettings });
    return { done, settings, aiHome, aiOpts };
  } finally {
    await gui.close().catch(() => {});
  }
}

test("GUI uninstall flow: default (keep unticked) deletes settings + AI entries", async () => {
  const { done, settings, aiHome } = await guiUninstall({ keepSettings: false });
  assert.equal(done.j.ok, true, JSON.stringify(done.j.errors));
  assert.ok(!existsSync(settings), "settings folder deleted via GUI");
  const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"], "AI entry removed via GUI");
});

test("GUI uninstall flow: Keep my settings ticked preserves settings, still removes entries", async () => {
  const { done, settings, aiHome } = await guiUninstall({ keepSettings: true });
  assert.equal(done.j.ok, true, JSON.stringify(done.j.errors));
  assert.ok(existsSync(join(settings, "config.json")), "settings kept via GUI");
  const cursorCfg = JSON.parse(readFileSync(join(aiHome, ".cursor", "mcp.json"), "utf8"));
  assert.ok(!cursorCfg.mcpServers["instagram-bridge"]);
});
