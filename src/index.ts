#!/usr/bin/env node
/**
 * index.ts — Instagram Posting MCP local bridge (v1).
 *
 * Temporary local server on the user's PC. No cloud server in v1.
 * Two modes:
 *   stdio (default) — local AI (Claude Code / Codex / VS Code) launches it
 *                     on demand; it exits when that AI stops using it.
 *   --http          — remote AI (e.g. over Tailscale) reaches it at
 *                     http://<pc>:8788/mcp with a secret token.
 *
 * Auto idle-off: after IDLE_TIMEOUT_MINUTES (default 5) with no tool
 * calls, the bridge logs and exits. The wake helper (wake-helper.js)
 * can start it again on an authenticated /wake signal.
 *
 * Flags:
 *   --help        show usage and exit
 *   --list-tools  print the tool names + descriptions, no token needed
 *   --dry-run     force dry-run mode (no real Instagram call)
 *   --http        Streamable HTTP mode instead of stdio
 *   --port N      HTTP port (default from MCP_HTTP_PORT / 8788)
 *   --relay       headless web-AI relay poll loop only (auto-start)
 *   --desktop     GUI mode for the desktop (Tauri) shell: no idle
 *                 auto-shutdown, GUI close does not stop the relay
 *   --uninstall-cleanup [--keep-settings]
 *                 sidecar clean uninstall for the desktop shell:
 *                 removes AI client entries + auto-start (wake /
 *                 relay / shell), disables web relay server-side
 *                 (best effort), deletes the settings folder and
 *                 credential-store entries unless --keep-settings.
 *                 Prints a JSON result; exit 0 clean, 2 partial/refused.
 *   --print-url   with GUI mode: print exactly one stdout line,
 *                 JSON {"url":...,"port":...}, once listening
 *                 (the session token is inside the URL) — the
 *                 desktop shell handshake; all other logs go to stderr
 */
import { timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { config, credentialsStatus } from "./config.js";
import { canCallLiveAny, migratePlaintextTokens, setForceTokenMigration } from "./accounts.js";
import { registerTools, TOOL_NAMES, postStoryCore } from "./tools.js";
import { startScheduledStoryTicker } from "./scheduled-stories.js";
import { startWakeHelper } from "./wake.js";
import { startConnect } from "./connect.js";
import { buildStatusText } from "./status.js";
import { runSetupWizard } from "./setup.js";
import { startGui } from "./gui.js";
import { getSharedRelay, relayMcpInstructions } from "./relay.js";
import { isBridgeEnabled } from "./power.js";
import { performCleanUninstall } from "./uninstall.js";
import { BRIDGE_VERSION } from "./version.js";

const args = process.argv.slice(2);
const isHttp = args.includes("--http");
const dryRunFlag = args.includes("--dry-run");
if (dryRunFlag) process.env.IG_DRY_RUN = "true";
const portArg = args.indexOf("--port");
const portVal = portArg >= 0 ? Number(args[portArg + 1]) : config.httpPort;
const ephemeralOk = args.includes("--wake") || args.includes("--connect"); // port 0 = OS-picked (tests)
if (!Number.isInteger(portVal) || portVal < (ephemeralOk ? 0 : 1) || portVal > 65535) {
  console.error(`[instagram-mcp-bridge] Invalid --port "${portArg >= 0 ? args[portArg + 1] : ""}" — use a port number 1-65535, or leave it out (default ${config.httpPort}).`);
  process.exit(1);
}
const httpPort = portVal;

const TOOL_DESCRIPTIONS: Record<string, string> = {
  post_reel: "Publish a Reel (<90s, <100MB, 1080x1920, cover optional) — follows the bridge approval mode (ask/draft create a draft approved only in the bridge app, auto publishes directly)",
  post_feed_image: "Publish a feed photo — follows the bridge approval mode (ask/draft/auto)",
  post_story: "Publish a Story (image or video) — follows the bridge approval mode (ask/draft/auto)",
  schedule_post: "Schedule a reel/feed image (Meta) or story (local queue, PC + bridge must be running when due) — follows the bridge approval mode (ask/draft/auto)",
  list_posts: "List recent posts/reels (read-only)",
  get_post_insights: "Lifetime insights for one post (read-only)",
  get_account_insights: "Account totals/trends (read-only)",
  update_post_settings: "Turn comments on/off on a post — approval required first",
  request_uninstall: "Start the uninstall flow — returns a one-time link; nothing is deleted until the user clicks the final Uninstall button in their browser",
  set_startup_mode: "Switch between auto-start and on-demand, any time, no reinstall — confirm=false only returns the Yes/No question, confirm=true creates an in-app approval request and saves it to config.json",
  list_accounts: "List the Instagram accounts the bridge can post to (id, username, default) — read-only, never shows tokens",
  set_default_account: "Change the default posting account — confirm=false only returns the Yes/No question, confirm=true creates an in-app approval request",
  bridge_status: "Check the master power switch (ON/OFF), approval mode (ask/auto/draft) and queued scheduled stories — read-only, works while OFF; scheduled Meta posts are not cancelled by turning it off",
  transfer_access: "Request giving another AI bridge access — NEVER executes by itself; creates a pending request the user must approve in the bridge app GUI",
};

if (args.includes("--help")) {
  console.log(`Instagram Posting MCP — local bridge v${BRIDGE_VERSION}
Temporary local server on your PC. No cloud server in v1.

Usage:
  node dist/index.js                  stdio mode (default, local AI)
  node dist/index.js --http           HTTP mode on port ${httpPort} (remote AI via Tailscale)
  node dist/index.js --http --port N  HTTP mode on port N
  node dist/index.js --dry-run        force dry-run (no real Instagram call)
  node dist/index.js --list-tools     print the tools and exit
  node dist/index.js --setup          guided setup with your OWN Meta App (~10-15 min, alternative)
  node dist/index.js --connect        one-click connect via Unified Login (main route: sign in with Instagram or Facebook, no Page needed)
  node dist/index.js --connect --facebook  connect via Facebook instead (optional; enables Page cross-post)
  node dist/index.js --connect --instagram legacy Instagram Login route (only for apps that already have it)
  node dist/index.js --wake           tiny wake listener for auto-start / remote AI
  node dist/index.js --gui            open the dashboard in your browser (also on double-click)
  node dist/index.js --desktop        dashboard for the desktop shell (no idle shutdown, relay survives GUI close)
  node dist/index.js --desktop --print-url  desktop mode + one JSON {"url","port"} line on stdout once listening
  node dist/index.js --relay          web-AI relay only, headless (for auto-start; enable web access in the dashboard first)
  node dist/index.js --uninstall-cleanup [--keep-settings]  clean uninstall sidecar (desktop shell): AI entries + auto-start + settings; JSON result, exit 0/2
  node dist/index.js --status         terminal status + next steps (for tech users)
  node dist/index.js --store-tokens   move plain-text tokens into the OS credential store (verified, reversible by reconnecting)
  node dist/index.js --help           this help

Tools (${TOOL_NAMES.length}): ${TOOL_NAMES.join(", ")}
Status: ${credentialsStatus()}
Idle-off: exits after ${config.idleTimeoutMinutes} min with no tool calls.
Docs: README.md in this folder.`);
  process.exit(0);
}

if (args.includes("--store-tokens")) {
  // Move plain-text config.json tokens into the OS credential store
  // (Windows DPAPI / macOS Keychain / Linux Secret Service). Plain
  // text is removed only after a verified read-back; on any failure
  // it is kept and reported. Prints status only — never a token.
  setForceTokenMigration(true);
  const results = migratePlaintextTokens();
  if (results.length === 0) {
    console.log("No accounts in config.json — nothing to migrate. (A legacy .env token is left as-is; reconnect Instagram once to move it into config.json + the OS store.)");
  }
  for (const r of results) console.log(`${r.account_id}: ${r.status} — ${r.detail}`);
  process.exit(results.some((r) => r.status === "kept_plain_text") ? 2 : 0);
}

if (args.includes("--list-tools")) {
  console.log(JSON.stringify({ tools: TOOL_NAMES.map((n) => ({ name: n, description: TOOL_DESCRIPTIONS[n] })), status: credentialsStatus() }, null, 2));
  process.exit(0);
}

// --- Packaged modes (single-file binary needs no extra files) -----------
// Parked modes (--connect/--wake/double-click status) own the process;
// the MCP server below must not also start.
let parked = false;
function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
}

if (args.includes("--uninstall-cleanup")) {
  // Sidecar for the desktop shell removing the app. Human intent is
  // the shell's uninstall action — this is never reachable from an
  // MCP tool. Relay disable is best-effort and happens before local
  // secrets are deleted; the JSON result goes to stdout for the shell.
  parked = true;
  (async () => {
    let relayDisable: "disabled" | "failed" | "not_enabled" = "not_enabled";
    try {
      const relay = getSharedRelay();
      if (relay.status().enabled) {
        const d = await relay.disable();
        relayDisable = d.warning ? "failed" : "disabled";
      }
    } catch { relayDisable = "failed"; }
    const result = await performCleanUninstall({
      keepSettings: args.includes("--keep-settings"),
      relayDisable,
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 2);
  })().catch((e: unknown) => {
    console.log(JSON.stringify({ ok: false, errors: [e instanceof Error ? e.message : String(e)] }, null, 2));
    process.exit(2);
  });
  setInterval(() => {}, 1 << 30); // park; cleanup owns the process
}

if (args.includes("--connect")) {
  const connectServer = startConnect({
    route: args.includes("--facebook") ? "facebook" : args.includes("--instagram") ? "instagram" : "unified",
    backend: argValue("--backend"),
    port: argValue("--port") !== undefined ? Number(argValue("--port")) : undefined,
    envPath: argValue("--env"),
    configPath: argValue("--config"),
    stay: args.includes("--stay"),
    openBrowser: !args.includes("--no-open"),
  }) as ReturnType<typeof startConnect> & { submitPickupCode?: (code: string) => boolean };
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question("After approving, type the code shown on that page here (never share it): ", (code) => {
      connectServer.submitPickupCode?.(code);
      rl.close();
    });
  }
  // Listener owns the process until connect succeeds (then exits).
  // No top-level await: the SEA bundle is CommonJS. Park forever;
  // the listener's server keeps the event loop alive meanwhile.
  parked = true;
  setInterval(() => {}, 1 << 30);
}

if (args.includes("--setup")) {
  // BYOA guided wizard: interactive, owns the process until done.
  parked = true;
  runSetupWizard()
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e: unknown) => {
      console.error("[instagram-mcp-bridge] Setup failed:", e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
  setInterval(() => {}, 1 << 30); // park; see --connect note above
}

if (args.includes("--relay")) {
  // Headless web-AI relay: poll loop only, no GUI, no stdio MCP.
  // Auto-start invokes this at login when web access is enabled
  // (see src/startup.ts — wake + relay entries):
  //   Windows: "<bridge.exe>" --relay   (HKCU Run, user hive)
  //   macOS:   LaunchAgent ProgramArguments [<bridge>, --relay]
  //   Linux:   autostart Exec=<bridge> --relay
  // If web access is not enabled yet, print why and exit 0 (clean
  // exit, so an auto-start entry installed early is harmless; it
  // starts working at the next login after the user enables web
  // access in the dashboard, and enabling in the dashboard starts
  // the loop immediately in that process). Auto-start entries must
  // NOT force-restart on clean exit, or this would respawn-loop.
  const relay = getSharedRelay();
  if (!isBridgeEnabled()) {
    console.log("[instagram-mcp-bridge] Bridge is OFF (master power switch), so the relay has nothing to do. Open the Instagram Posting MCP Bridge app and turn it on, then the relay will start. Exiting.");
    process.exit(0);
  }
  const st = relay.status();
  if (!st.enabled) {
    console.log("[instagram-mcp-bridge] Web AI access is OFF, so the relay has nothing to do. Open the dashboard (double-click the bridge), turn on Web AI access under Connect your AI, and the relay will start. Exiting.");
    process.exit(0);
  }
  if (!relay.startIfEnabled()) {
    console.error(`[instagram-mcp-bridge] Web relay could not start: ${relay.status().lastError ?? "unknown error"}`);
    process.exit(1);
  }
  console.log(`[instagram-mcp-bridge] Web AI relay running. Server URL: ${relay.status().mcpUrl ?? ""}`);
  console.log("Keep this PC on while a web AI posts. Stop with Ctrl+C.");
  const shutdown = () => { relay.stop(); process.exit(0); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  parked = true;
  setInterval(() => {}, 1 << 30); // park; poll loop owns the process
}

if (args.includes("--wake")) {
  startWakeHelper({ port: argValue("--port") !== undefined ? Number(argValue("--port")) : undefined });
  parked = true;
  setInterval(() => {}, 1 << 30); // park; see --connect note above
}

// Double-click / interactive terminal: open the browser dashboard
// instead of a terminal screen (normal users should not need a
// terminal). --status keeps the terminal screen for tech users.
// An MCP client launches the bridge over pipes (not a TTY), so the
// stdio protocol is never affected.
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
if (args.includes("--status")) {
  console.log(buildStatusText());
  process.exit(0);
}
const desktopMode = args.includes("--desktop");
const printUrl = args.includes("--print-url");
if (args.includes("--gui") || desktopMode || printUrl || (interactive && !isHttp && args.every((a) => a === "--dry-run"))) {
  parked = true;
  startGui({
    // Desktop shell shows the dashboard itself — don't also open a browser.
    openBrowser: !desktopMode && !args.includes("--no-open"),
    exitOnIdle: !desktopMode,
    desktop: desktopMode,
    // --print-url handshake: stdout carries exactly one JSON line, so
    // every other GUI log line goes to stderr.
    ...(printUrl ? { log: (m: string) => console.error(m) } : {}),
  })
    .then((handle) => {
      if (printUrl) console.log(JSON.stringify({ url: handle.url, port: handle.port }));
    })
    .catch((e: unknown) => {
      console.error("[instagram-mcp-bridge] Dashboard failed to start:", e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
  setInterval(() => {}, 1 << 30); // park; GUI server owns the process
}

// --- Auto idle-off -------------------------------------------------------
let idleTimer: NodeJS.Timeout | undefined;
function armIdleTimer(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    console.error(`[instagram-mcp-bridge] Idle for ${config.idleTimeoutMinutes} min — shutting down (temporary local server off). Start it again when you need to post.`);
    process.exit(0);
  }, config.idleTimeoutMinutes * 60_000);
  idleTimer.unref?.();
}
function poke(): void {
  armIdleTimer();
}

const server = new McpServer(
  { name: "instagram-posting-bridge", version: BRIDGE_VERSION },
  { instructions: relayMcpInstructions() },
);
registerTools(server, {
  poke,
  // Per-client auto-approve identity from MCP initialize clientInfo
  // (known only after the client connects, hence a resolver).
  client: () => server.server.getClientVersion()?.name,
});

async function main(): Promise<void> {
  armIdleTimer();
  // Publish locally queued scheduled stories when due while this
  // MCP process is running (GUI/relay/wake cover the other cases).
  startScheduledStoryTicker((a) => postStoryCore(a), {
    log: (m) => console.error(m),
  });
  if (!isHttp) {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error(`[instagram-mcp-bridge] Running (stdio). ${credentialsStatus()} Idle-off after ${config.idleTimeoutMinutes} min.`);
    return;
  }

  // HTTP mode — secret token required for live use.
  // FAIL CLOSED (fixed in the 2026-12-03 security audit): if the bridge
  // has live Instagram credentials and no MCP_SECRET_TOKEN, ANY machine
  // that can reach this port (LAN, or anyone on the Tailscale network)
  // could post to the account. Refuse to start instead of warning only.
  // Dry-run mode (no live calls possible) still starts with a warning.
  // NOTE: the check uses canCallLiveAny() (any account in config.json
  // OR .env), not the .env-only canCallLive() — with multi-account,
  // live credentials can live in config.json accounts while .env is
  // empty, and the old check would have let HTTP start unprotected.
  if (!config.secretToken && canCallLiveAny()) {
    console.error(
      "[instagram-mcp-bridge] REFUSING to start HTTP mode: live Instagram credentials are set " +
        "but MCP_SECRET_TOKEN is empty — anyone who could reach this port could post to the account. " +
        "Set a long random MCP_SECRET_TOKEN in .env and restart. (Dry-run mode is safe without one.)",
    );
    process.exit(1);
  }
  if (!config.secretToken) {
    console.error(
      "[instagram-mcp-bridge] WARNING: HTTP mode has NO MCP_SECRET_TOKEN set — " +
        "anyone who can reach this port can call the bridge. " +
        "Set MCP_SECRET_TOKEN in .env before real use (dry-run mode is safe: it makes no Instagram calls).",
    );
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Use POST /mcp with an MCP client." }));
      return;
    }
    const token = req.headers["x-mcp-token"] ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const tokenOk = (() => {
      if (!config.secretToken) return true;
      const a = Buffer.from(String(token ?? "")), b = Buffer.from(config.secretToken);
      return a.length === b.length && timingSafeEqual(a, b);
    })();
    if (!tokenOk) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing or wrong MCP secret token (X-MCP-Token / Bearer)." }));
      return;
    }
    poke();
    try {
      await transport.handleRequest(req, res, req.method === "POST" ? await readBody(req) : undefined);
    } catch (e) {
      console.error("[instagram-mcp-bridge] HTTP error:", e);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      }
    }
  });
  http.listen(httpPort, process.env.MCP_HTTP_HOST || "127.0.0.1", () => {
    console.error(`[instagram-mcp-bridge] Running (HTTP) on :${httpPort}/mcp. ${credentialsStatus()} Idle-off after ${config.idleTimeoutMinutes} min.`);
  });
}

const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024; // MCP requests are small JSON; cap the body so a huge request cannot exhaust memory.

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_HTTP_BODY_BYTES) {
        tooBig = true;
        req.destroy();
        reject(new Error("Request body too large (over 10 MB)."));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return;
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : undefined);
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

if (!parked) {
  main().catch((e: unknown) => {
    console.error("[instagram-mcp-bridge] Fatal:", e);
    process.exit(1);
  });
}
