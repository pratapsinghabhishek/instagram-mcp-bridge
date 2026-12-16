/**
 * persistence.test.mjs — Stage 2: app-data settings persistence,
 * legacy migration, wake+relay auto-start, cross-platform quoting,
 * uninstall completeness, ffprobe-absence behaviour.
 * Run after `npm run build`: node --test test/persistence.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
process.env.BRIDGE_MEDIA_FOLDERS = tmpdir(); // test media lives in tmp, outside home
import { join } from "node:path";

const tmp = (name) => mkdtempSync(join(tmpdir(), `ig-bridge-${name}-`));

const {
  resolveConfigDir, appDataConfigDir, migrateLegacyConfig, ensureConfigDir,
} = await import("../dist/config.js");
const {
  getAutostartPlan, applyStartupMode, syncAutostartEntries, getAutostartStatus,
  windowsCommand, desktopExec,
} = await import("../dist/startup.js");
const { performUninstall } = await import("../dist/uninstall.js");
const { checkVideo, ffprobeAvailable } = await import("../dist/validate.js");
const { describeTokenStore } = await import("../dist/token-store.js");

test("config dir: SEA uses per-OS app-data, dev stays repo-local, overrides win", () => {
  // Windows: %APPDATA%\InstagramPostingBridge
  assert.equal(
    resolveConfigDir({ platform: "win32", sea: true, env: { APPDATA: "C:\\Users\\A B\\AppData\\Roaming" }, home: "C:\\Users\\A B" }),
    "C:\\Users\\A B\\AppData\\Roaming\\InstagramPostingBridge",
  );
  // Windows without APPDATA falls back under the profile.
  assert.equal(
    appDataConfigDir({ platform: "win32", env: {}, home: "C:\\Users\\ab" }),
    "C:\\Users\\ab\\AppData\\Roaming\\InstagramPostingBridge",
  );
  // macOS: ~/Library/Application Support/InstagramPostingBridge
  assert.equal(
    resolveConfigDir({ platform: "darwin", sea: true, env: {}, home: "/Users/ab" }),
    "/Users/ab/Library/Application Support/InstagramPostingBridge",
  );
  // Linux: XDG, else ~/.config
  assert.equal(
    resolveConfigDir({ platform: "linux", sea: true, env: { XDG_CONFIG_HOME: "/home/ab/xdg" }, home: "/home/ab" }),
    "/home/ab/xdg/instagram-posting-bridge",
  );
  assert.equal(
    resolveConfigDir({ platform: "linux", sea: true, env: {}, home: "/home/ab" }),
    "/home/ab/.config/instagram-posting-bridge",
  );
  // Relative XDG is invalid per spec — ignored.
  assert.equal(
    resolveConfigDir({ platform: "linux", sea: true, env: { XDG_CONFIG_HOME: "relative" }, home: "/home/ab" }),
    "/home/ab/.config/instagram-posting-bridge",
  );
  // Dev (non-SEA): repo folder, unchanged.
  assert.equal(
    resolveConfigDir({ platform: "linux", sea: false, env: {}, home: "/home/ab", devDir: "/repo" }),
    "/repo",
  );
  // Overrides beat everything; BRIDGE_CONFIG_DIR beats legacy BRIDGE_HOME.
  assert.equal(
    resolveConfigDir({ platform: "win32", sea: true, env: { BRIDGE_CONFIG_DIR: "D:\\cfg", BRIDGE_HOME: "D:\\old", APPDATA: "C:\\x" }, home: "C:\\u" }),
    "D:\\cfg",
  );
  assert.equal(
    resolveConfigDir({ platform: "linux", sea: true, env: { BRIDGE_HOME: "/tmp/old" }, home: "/home/ab" }),
    "/tmp/old",
  );
});

test("legacy migration: copies config+.env 0600, leaves originals, preserves identity", () => {
  const legacy = tmp("legacy");
  const target = join(tmp("appdata"), "InstagramPostingBridge");
  const cfg = {
    startup_mode: "auto_start",
    default_account_id: "creator-one",
    accounts: [{ id: "creator-one", username: "creator.one", ig_user_id: "1784", token_ref: "keychain:creator-one", token_expires_at: 1893456000000 }],
    relay: { relay_id: "relay-abc", enabled: true, relay_secret_ref: "keychain:relay:relay-abc" },
  };
  writeFileSync(join(legacy, "config.json"), JSON.stringify(cfg), { mode: 0o644 });
  writeFileSync(join(legacy, ".env"), "IG_DRY_RUN=false\n", { mode: 0o644 });

  const r = migrateLegacyConfig({ targetDir: target, legacyDir: legacy });
  assert.equal(r.migrated, true);
  assert.deepEqual(r.copied.sort(), [".env", "config.json"]);
  // Relay identity + account + startup survive the "update" intact.
  assert.deepEqual(JSON.parse(readFileSync(join(target, "config.json"), "utf8")), cfg);
  assert.equal(readFileSync(join(target, ".env"), "utf8"), "IG_DRY_RUN=false\n");
  if (process.platform !== "win32") {
    assert.equal(statSync(join(target, "config.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(target, ".env")).mode & 0o777, 0o600);
  }
  // Copy, not move: legacy backup remains.
  assert.ok(existsSync(join(legacy, "config.json")));
  assert.ok(existsSync(join(legacy, ".env")));
});

test("legacy migration: never overwrites existing app-data settings", () => {
  const legacy = tmp("legacy2");
  const target = tmp("appdata2");
  writeFileSync(join(legacy, "config.json"), JSON.stringify({ startup_mode: "on_demand", marker: "legacy" }));
  writeFileSync(join(legacy, ".env"), "FROM=legacy\n");
  writeFileSync(join(target, "config.json"), JSON.stringify({ startup_mode: "auto_start", marker: "current" }));
  writeFileSync(join(target, ".env"), "FROM=current\n");

  const r = migrateLegacyConfig({ targetDir: target, legacyDir: legacy });
  assert.equal(r.migrated, false);
  assert.equal(r.reason, "existing-config");
  assert.equal(JSON.parse(readFileSync(join(target, "config.json"), "utf8")).marker, "current");
  assert.equal(readFileSync(join(target, ".env"), "utf8"), "FROM=current\n");

  // No legacy config: nothing happens. Same folder: nothing happens.
  const empty = tmp("empty");
  assert.equal(migrateLegacyConfig({ targetDir: tmp("t3"), legacyDir: empty }).reason, "no-legacy-config");
  assert.equal(migrateLegacyConfig({ targetDir: legacy, legacyDir: legacy }).reason, "same-folder");
});

test("auto-start plan Windows: wake+relay Run values, quoted paths with spaces", () => {
  const exe = "C:\\Users\\Test User\\My Apps\\bridge.exe";
  const both = getAutostartPlan("auto_start", {
    platform: "win32", sea: true, execPath: exe, webAccessEnabled: true, home: "C:\\Users\\Test User",
  });
  assert.equal(both.includesRelay, true);
  assert.equal(both.runCommands.length, 2);
  assert.equal(both.runCommands[0].args[3], "InstagramMCPBridge");
  assert.equal(both.runCommands[0].args.at(-2), `"${exe}" "--wake"`);
  assert.equal(both.runCommands[1].args[3], "InstagramMCPBridgeRelay");
  assert.equal(both.runCommands[1].args.at(-2), `"${exe}" "--relay"`);

  // Web off: wake added, stale relay value removed (no respawn risk).
  const wakeOnly = getAutostartPlan("auto_start", {
    platform: "win32", sea: true, execPath: exe, webAccessEnabled: false,
  });
  assert.equal(wakeOnly.includesRelay, false);
  assert.equal(wakeOnly.runCommands[1].args[0], "delete");
  assert.equal(wakeOnly.runCommands[1].args[3], "InstagramMCPBridgeRelay");

  // On-demand removes both.
  const off = getAutostartPlan("on_demand", { platform: "win32", sea: true, execPath: exe, webAccessEnabled: true });
  assert.deepEqual(off.runCommands.map((c) => c.args[3]), ["InstagramMCPBridge", "InstagramMCPBridgeRelay"]);
  assert.ok(off.runCommands.every((c) => c.args[0] === "delete"));

  assert.equal(windowsCommand(["C:\\a b\\x.exe", "--relay"]), '"C:\\a b\\x.exe" "--relay"');
});

test("auto-start plan macOS: two plists, RunAtLoad, crash-only KeepAlive", () => {
  const plan = getAutostartPlan("auto_start", {
    platform: "darwin", home: "/Users/test user", sea: true,
    execPath: "/Users/test user/My Apps/bridge", webAccessEnabled: true,
  });
  assert.equal(plan.createFiles.length, 2);
  const [wake, relay] = plan.createFiles;
  assert.match(wake.path, /LaunchAgents\/com\.instagram-mcp-bridge\.plist$/);
  assert.match(relay.path, /LaunchAgents\/com\.instagram-mcp-bridge\.relay\.plist$/);
  for (const f of plan.createFiles) {
    assert.match(f.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    // Restart only after a crash — clean exit 0 (relay disabled) never respawns.
    assert.match(f.content, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(f.content, /<string>\/Users\/test user\/My Apps\/bridge<\/string>/);
  }
  assert.match(wake.content, /<string>--wake<\/string>/);
  assert.match(relay.content, /<string>--relay<\/string>/);

  const wakeOnly = getAutostartPlan("auto_start", {
    platform: "darwin", home: "/Users/t", sea: true, execPath: "/Users/t/bridge", webAccessEnabled: false,
  });
  assert.equal(wakeOnly.createFiles.length, 1);
  assert.match(wakeOnly.removeFiles[0], /com\.instagram-mcp-bridge\.relay\.plist$/);

  const off = getAutostartPlan("on_demand", { platform: "darwin", home: "/Users/t" });
  assert.equal(off.removeFiles.length, 2);
});

test("auto-start plan Linux: two .desktop files, spec quoting, units cleaned", () => {
  const plan = getAutostartPlan("auto_start", {
    platform: "linux", home: "/home/test", sea: true,
    execPath: "/home/test/my apps/bridge", webAccessEnabled: true,
  });
  assert.equal(plan.createFiles.length, 2);
  assert.match(plan.createFiles[0].content, /Exec="\/home\/test\/my apps\/bridge" --wake/);
  assert.match(plan.createFiles[1].content, /Exec="\/home\/test\/my apps\/bridge" --relay/);
  assert.ok(plan.removeFiles.some((p) => p.endsWith("instagram-mcp-bridge.service")));
  assert.ok(plan.removeFiles.some((p) => p.endsWith("instagram-mcp-bridge-relay.service")));

  const off = getAutostartPlan("on_demand", { platform: "linux", home: "/home/test" });
  assert.equal(off.removeFiles.length, 4); // 2 desktop + 2 units

  // Desktop Entry escaping of reserved characters.
  assert.equal(desktopExec(["/opt/a$b/bridge", "--relay"]), '"/opt/a\\$b/bridge" --relay');
  assert.equal(desktopExec(["/opt/bridge", "--wake"]), "/opt/bridge --wake");
});

test("apply + sync + status on a fake home (Linux and macOS shapes)", async () => {
  for (const platform of ["linux", "darwin"]) {
    const home = tmp(`home-${platform}`);
    const cfgDir = tmp(`cfg-${platform}`);
    const configPath = join(cfgDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ relay: { relay_id: "r1", enabled: true } }));
    const opts = {
      platform, home, sea: true, execPath: join(home, "bridge"), configPath,
    };
    const on = await applyStartupMode("auto_start", opts);
    assert.equal(on.ok, true, on.error);
    assert.equal(on.includesRelay, true);
    let st = getAutostartStatus(opts);
    assert.equal(st.mode, "auto_start");
    assert.equal(st.wakeEntry, true);
    assert.equal(st.relayEntry, true);
    assert.match(st.summary, /web relay start at login/);
    // Other config keys preserved.
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).relay.relay_id, "r1");

    // Web access turned off -> sync removes only the relay entry.
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    cfg.relay.enabled = false;
    writeFileSync(configPath, JSON.stringify(cfg));
    const synced = await syncAutostartEntries(opts);
    assert.equal(synced.ok, true);
    st = getAutostartStatus(opts);
    assert.equal(st.wakeEntry, true);
    assert.equal(st.relayEntry, false);
    assert.equal(st.mode, "auto_start");

    // On-demand removes everything; sync then no-ops.
    const off = await applyStartupMode("on_demand", opts);
    assert.equal(off.ok, true);
    st = getAutostartStatus(opts);
    assert.equal(st.mode, "on_demand");
    assert.equal(st.wakeEntry, false);
    assert.equal(st.relayEntry, false);
    assert.equal(await syncAutostartEntries(opts), null);
  }
});

test("uninstall: both entries removed; settings only deleted on explicit tick", () => {
  // macOS shape with real files.
  const home = tmp("uninstall-home");
  const settings = tmp("uninstall-settings");
  const install = tmp("uninstall-install");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.plist"), "x");
  writeFileSync(join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.relay.plist"), "x");
  for (const d of [settings, install]) {
    writeFileSync(join(d, "config.json"), "{}");
    writeFileSync(join(d, ".env"), "IG_DRY_RUN=false\n");
    writeFileSync(join(d, ".wake-secret"), "s");
  }

  // Keep settings: entries go, settings + legacy copies stay.
  let r = performUninstall({
    deleteToken: false, platform: "darwin", home, settingsDir: settings, installDir: install,
    relayDisable: "disabled",
  });
  assert.equal(r.ok, true);
  assert.ok(!existsSync(join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.plist")));
  assert.ok(!existsSync(join(home, "Library", "LaunchAgents", "com.instagram-mcp-bridge.relay.plist")));
  assert.ok(existsSync(join(settings, "config.json")), "settings kept without explicit tick");
  assert.ok(r.removed.some((x) => /Web AI access disabled/.test(x)));
  assert.ok(r.kept.some((x) => x.includes(settings)));

  // Delete ticked: settings AND legacy beside-program copies go.
  r = performUninstall({
    deleteToken: true, platform: "darwin", home, settingsDir: settings, installDir: install,
    relayDisable: "failed",
  });
  for (const d of [settings, install]) {
    assert.ok(!existsSync(join(d, "config.json")));
    assert.ok(!existsSync(join(d, ".env")));
    assert.ok(!existsSync(join(d, ".wake-secret")));
  }
  assert.ok(r.kept.some((x) => /could not be revoked/.test(x)));
});

test("uninstall Windows: wake + relay + shell Run values deleted via reg", () => {
  const calls = [];
  const home = tmp("uninstall-win");
  const settings = tmp("uninstall-win-settings");
  const r = performUninstall({
    deleteToken: true, platform: "win32", home, settingsDir: settings,
    installDir: join(home, "apps"), appDataDir: join(home, "AppData", "Roaming"),
    runCommand: (file, args) => calls.push([file, ...args]),
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c[4]), ["InstagramMCPBridge", "InstagramMCPBridgeRelay", "InstagramMCPBridgeShell"]);
  assert.ok(calls.every((c) => c[0] === "reg" && c[1] === "delete"));
});

test("ffprobe absent: video check warns clearly and still passes", () => {
  const dir = tmp("ffprobe");
  const video = join(dir, "reel.mp4");
  writeFileSync(video, Buffer.alloc(1024));
  // No bundled ffprobe (empty exeDir) and an empty PATH.
  const probeOpts = { exeDir: dir, env: { PATH: "/nonexistent-bridge-test" } };
  assert.equal(ffprobeAvailable(probeOpts), false);
  const v = checkVideo(video, probeOpts);
  assert.equal(v.ok, true, "posting must still work without ffprobe");
  assert.ok(v.warnings.some((w) => /ffprobe is not installed/.test(w) && /still posts/.test(w)));
});

test("token-store fallback messages are platform-specific and actionable", () => {
  assert.match(describeTokenStore("win32"), /DPAPI/);
  assert.match(describeTokenStore("darwin"), /Keychain/);
  assert.match(describeTokenStore("linux"), /Secret Service/);
  assert.match(describeTokenStore("freebsd"), /config\.json/);
});

test("ai-clients: exe path with spaces survives JSON and TOML configs", async () => {
  const { addAiClient, listAiClients } = await import("../dist/ai-clients.js");
  const home = tmp("ai-home");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  const command = "C:\\Users\\Test User\\My Apps\\bridge.exe";
  const opts = {
    homeDir: home, platform: "win32", env: { APPDATA: join(home, "AppData", "Roaming") },
    bridgeCommand: { command }, whichFn: () => null,
  };
  const r1 = await addAiClient("cursor", opts);
  assert.equal(r1.ok, true);
  const cursorCfg = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  assert.equal(cursorCfg.mcpServers["instagram-bridge"].command, command);

  const r2 = await addAiClient("codex", opts);
  assert.equal(r2.ok, true);
  const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  assert.ok(toml.includes(JSON.stringify(command)), "TOML string escapes backslashes");
  const listed = listAiClients(opts);
  assert.equal(listed.find((c) => c.id === "cursor").connected, true);
  assert.equal(listed.find((c) => c.id === "codex").connected, true);
});

test("migration + settings dir refuse symlinks", (t) => {
  if (process.platform === "win32") return t.skip("symlink creation needs privilege on Windows");
  // Symlinked legacy config is not copied through.
  const legacy = tmp("legacy-link");
  const elsewhere = tmp("elsewhere");
  writeFileSync(join(elsewhere, "secret.json"), JSON.stringify({ marker: "elsewhere" }));
  symlinkSync(join(elsewhere, "secret.json"), join(legacy, "config.json"));
  const target = join(tmp("appdata-link"), "InstagramPostingBridge");
  const r = migrateLegacyConfig({ targetDir: target, legacyDir: legacy });
  assert.equal(r.migrated, false);
  assert.equal(r.reason, "failed");
  assert.equal(existsSync(join(target, "config.json")), false);

  // A dangling symlink at the target counts as existing settings.
  const legacy2 = tmp("legacy2-link");
  writeFileSync(join(legacy2, "config.json"), JSON.stringify({ marker: "legacy" }));
  const target2 = tmp("appdata2-link");
  symlinkSync(join(target2, "nowhere.json"), join(target2, "config.json"));
  const r2 = migrateLegacyConfig({ targetDir: target2, legacyDir: legacy2 });
  assert.equal(r2.reason, "existing-config");

  // ensureConfigDir refuses a symlinked settings folder outright.
  const real = tmp("real-settings");
  const linkParent = tmp("link-parent");
  const link = join(linkParent, "settings");
  symlinkSync(real, link, "dir");
  assert.throws(() => ensureConfigDir(link), /symbolic link/);
});
